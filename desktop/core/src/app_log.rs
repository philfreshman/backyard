//! The app's own log (docs/desktop.md): what it did and what went wrong, in a file that is still
//! there after a restart.
//!
//! Anything in the app can call [`info`], [`warn`] and [`error`]. They never fail and never wait:
//! a thread of its own writes the file. Secrets and the home folder are taken out before that
//! ([`crate::redact`]). Write a repository as `repository owner/name`, so that a problem report
//! finds its name even after the repository was unlinked.

use crate::redact;
use std::collections::HashMap;
use std::fmt::Display;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

pub const FILE: &str = "backyard.log";
/// The one before, which is replaced each time [`FILE`] is full.
pub const OLD_FILE: &str = "backyard.old.log";
/// The size of each of the two files. Together they hold some ten thousand messages.
pub const MAX_FILE_SIZE: u64 = 512 * 1024;
/// An error text of an engine can hold a whole web page.
const MAX_MESSAGE_LENGTH: usize = 2000;
/// How many messages can wait for a slow disk. Any more are left out.
const MAX_WAITING: usize = 1000;
/// How long to wait for the file when the app ends or reads it.
const FLUSH_TIMEOUT: Duration = Duration::from_secs(1);
const FLUSH_RETRY: Duration = Duration::from_millis(5);
/// How long [`changed`] leaves out the same message about the same thing.
const REPEAT_AFTER: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    Info,
    Warn,
    Error,
}

impl Level {
    /// Of the same length, so that the messages stand below each other.
    fn label(self) -> &'static str {
        match self {
            Self::Info => "info ",
            Self::Warn => "warn ",
            Self::Error => "error",
        }
    }
}

static LOG: OnceLock<AppLog> = OnceLock::new();

/// Starts the log of this app in `folder`. Messages before that only go to the console.
pub fn start(folder: &Path, home: &Path) {
    if LOG.set(AppLog::with_echo(folder, home, true)).is_ok() {
        log_panics();
    }
}

pub fn info(message: impl Display) {
    write(Level::Info, &message);
}

pub fn warn(message: impl Display) {
    write(Level::Warn, &message);
}

pub fn error(message: impl Display) {
    write(Level::Error, &message);
}

/// For something that is asked again and again: the same message about the same `topic` is left
/// out for a while.
pub fn changed(level: Level, topic: &str, message: impl Display) {
    match LOG.get() {
        Some(log) => log.changed(level, topic, &message),
        None => write(level, &message),
    }
}

/// What the log says, the oldest message first.
pub fn read() -> String {
    LOG.get().map(AppLog::read).unwrap_or_default()
}

/// Waits a moment until everything is in the file. Only needed when the app is about to end.
pub fn flush() {
    if let Some(log) = LOG.get() {
        log.flush();
    }
}

fn write(level: Level, message: &dyn Display) {
    match LOG.get() {
        Some(log) => log.write(level, message),
        None => to_console(&line(level, message, Path::new(""))),
    }
}

/// A crash is what the log is needed for most.
fn log_panics() {
    let show = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |panic| {
        error(format_args!("crash: {panic}"));
        flush();
        show(panic);
    }));
}

enum Entry {
    Line(String),
    /// Answered once every line before it was handled.
    Flush(SyncSender<()>),
}

/// The log in one folder. The app has one, see [`start`].
pub struct AppLog {
    entries: SyncSender<Entry>,
    /// Messages that never reached the file.
    lost: Arc<AtomicUsize>,
    /// The latest message about each topic, and when it was written.
    latest: Mutex<HashMap<String, (String, Instant)>>,
    folder: PathBuf,
    home: PathBuf,
}

impl AppLog {
    pub fn open(folder: &Path, home: &Path) -> Self {
        Self::with_echo(folder, home, false)
    }

    /// With `echo`, the messages also go to the console, for whoever started the app there.
    fn with_echo(folder: &Path, home: &Path, echo: bool) -> Self {
        let (entries, waiting) = mpsc::sync_channel(MAX_WAITING);
        let lost = Arc::new(AtomicUsize::new(0));
        let file = LogFile {
            folder: folder.to_path_buf(),
            lost: lost.clone(),
            echo,
        };
        // Without the thread nobody receives the messages, and each one counts as lost.
        let _ = std::thread::Builder::new()
            .name("app-log".into())
            .spawn(move || file.write_all(&waiting));
        Self {
            entries,
            lost,
            latest: Mutex::default(),
            folder: folder.to_path_buf(),
            home: home.to_path_buf(),
        }
    }

    pub fn write(&self, level: Level, message: &dyn Display) {
        let line = line(level, message, &self.home);
        if self.entries.try_send(Entry::Line(line)).is_err() {
            self.lost.fetch_add(1, Ordering::Relaxed);
        }
    }

    pub fn changed(&self, level: Level, topic: &str, message: &dyn Display) {
        let message = message.to_string();
        if self.is_news(topic, &message) {
            self.write(level, &message);
        }
    }

    fn is_news(&self, topic: &str, message: &str) -> bool {
        let mut latest = self.latest.lock().unwrap_or_else(PoisonError::into_inner);
        let is_repeated = latest
            .get(topic)
            .is_some_and(|(known, at)| known == message && at.elapsed() < REPEAT_AFTER);
        if !is_repeated {
            latest.insert(topic.into(), (message.into(), Instant::now()));
        }
        !is_repeated
    }

    pub fn read(&self) -> String {
        self.flush();
        [OLD_FILE, FILE]
            .iter()
            .filter_map(|file| std::fs::read(self.folder.join(file)).ok())
            .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
            .collect()
    }

    pub fn flush(&self) {
        let deadline = Instant::now() + FLUSH_TIMEOUT;
        let (done, is_done) = mpsc::sync_channel(1);
        while let Err(TrySendError::Full(_)) = self.entries.try_send(Entry::Flush(done.clone())) {
            if Instant::now() >= deadline {
                return;
            }
            std::thread::sleep(FLUSH_RETRY);
        }
        let _ = is_done.recv_timeout(deadline.saturating_duration_since(Instant::now()));
    }
}

/// The file, as its own thread sees it.
struct LogFile {
    folder: PathBuf,
    lost: Arc<AtomicUsize>,
    echo: bool,
}

impl LogFile {
    fn write_all(&self, entries: &Receiver<Entry>) {
        for entry in entries {
            match entry {
                Entry::Line(line) => {
                    self.write(&line);
                    if self.echo {
                        to_console(&line);
                    }
                }
                Entry::Flush(done) => {
                    let _ = done.try_send(());
                }
            }
        }
    }

    fn write(&self, line: &str) {
        let lost = self.lost.swap(0, Ordering::Relaxed);
        let written = if lost == 0 {
            self.append(line)
        } else {
            self.end_line()
                .and_then(|()| self.append(&format!("{}{line}", lost_line(lost))))
        };
        if written.is_err() {
            self.lost.fetch_add(lost + 1, Ordering::Relaxed);
        }
    }

    /// A full disk may have cut off the last line.
    fn end_line(&self) -> io::Result<()> {
        match std::fs::read(self.folder.join(FILE)) {
            Ok(text) if text.last().is_some_and(|last| *last != b'\n') => self.append("\n"),
            _ => Ok(()),
        }
    }

    /// Opens the file each time, so it can also be deleted while the app runs.
    fn append(&self, text: &str) -> io::Result<()> {
        std::fs::create_dir_all(&self.folder)?;
        let path = self.folder.join(FILE);
        let size = std::fs::metadata(&path).map_or(0, |file| file.len());
        if size + text.len() as u64 > MAX_FILE_SIZE && size > 0 {
            std::fs::rename(&path, self.folder.join(OLD_FILE))?;
        }
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)?
            .write_all(text.as_bytes())
    }
}

fn lost_line(count: usize) -> String {
    let messages = if count == 1 { "message" } else { "messages" };
    let message = format!("{count} {messages} could not be written before this one");
    line(Level::Warn, &message, Path::new(""))
}

fn line(level: Level, message: &dyn Display, home: &Path) -> String {
    let now = OffsetDateTime::now_utc();
    let now = now.replace_nanosecond(0).unwrap_or(now);
    let time = now.format(&Rfc3339).unwrap_or_default();
    let message = redact::without_home(&redact::without_secrets(&message.to_string()), home);
    format!(
        "{time} {} {}\n",
        level.label(),
        shortened(&one_line(&message))
    )
}

fn one_line(message: &str) -> String {
    let words = message
        .split(|c: char| c.is_whitespace() || c.is_control())
        .filter(|word| !word.is_empty());
    words.collect::<Vec<_>>().join(" ")
}

pub(crate) fn shortened(message: &str) -> String {
    match message.char_indices().nth(MAX_MESSAGE_LENGTH) {
        Some((end, _)) => format!("{}…", &message[..end]),
        None => message.to_string(),
    }
}

/// `eprintln!` would crash the app if nobody takes its output any more.
fn to_console(line: &str) {
    let _ = io::stderr().write_all(line.as_bytes());
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    const HOME: &str = "/Users/mira";

    fn open(folder: &Path) -> AppLog {
        AppLog::open(folder, Path::new(HOME))
    }

    fn messages(log: &AppLog) -> Vec<String> {
        let lines = log.read();
        // After the time and the level.
        lines
            .lines()
            .map(|line| line.splitn(3, ' ').last().unwrap().trim_start().to_string())
            .collect()
    }

    #[test]
    fn writes_the_time_and_the_level() {
        let dir = tempfile::tempdir().unwrap();
        let log = open(&dir.path().join("new folder"));

        log.write(Level::Info, &"started");
        log.write(Level::Error, &format_args!("job {} failed", 2));

        let text = log.read();
        let lines: Vec<_> = text.lines().collect();
        assert_eq!(lines.len(), 2, "{text}");
        assert!(lines[0].ends_with("Z info  started"), "{text}");
        assert!(lines[1].ends_with("Z error job 2 failed"), "{text}");
        // Such as 2026-12-24T09:15:02Z.
        let time = regex::Regex::new(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ ").unwrap();
        assert!(lines.iter().all(|line| time.is_match(line)), "{text}");
    }

    #[test]
    fn still_has_the_messages_from_before_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let log = open(dir.path());
        log.write(Level::Warn, &"it went wrong");
        log.flush();
        drop(log);

        let log = open(dir.path());
        log.write(Level::Info, &"started again");

        assert_eq!(messages(&log), ["it went wrong", "started again"]);
    }

    #[test]
    fn stays_small_and_keeps_the_newest_messages() {
        let dir = tempfile::tempdir().unwrap();
        let long = "x".repeat(1000);
        let count = 4 * MAX_FILE_SIZE as usize / long.len();
        let log = open(dir.path());

        for number in 0..count {
            log.write(Level::Info, &format_args!("{number} {long}"));
            if number % (MAX_WAITING / 2) == 0 {
                log.flush();
            }
        }
        log.flush();

        for file in [FILE, OLD_FILE] {
            let size = fs::metadata(dir.path().join(file)).unwrap().len();
            assert!(size <= MAX_FILE_SIZE, "{file} has {size} bytes");
        }
        let numbers: Vec<usize> = messages(&log)
            .iter()
            .map(|message| message.split(' ').next().unwrap().parse().unwrap())
            .collect();
        assert_eq!(*numbers.last().unwrap(), count - 1);
        assert!(numbers.windows(2).all(|pair| pair[1] == pair[0] + 1));
        // More than one file full, so a restart right after a change of files loses nothing.
        assert!(numbers.len() * long.len() > MAX_FILE_SIZE as usize);
    }

    #[test]
    fn never_has_a_secret_or_the_home_folder() {
        let dir = tempfile::tempdir().unwrap();
        let log = open(dir.path());

        log.write(Level::Info, &"token=abcdef at /Users/mira/x");

        assert_eq!(messages(&log), ["token=[hidden] at ~/x"]);
        let file = fs::read_to_string(dir.path().join(FILE)).unwrap();
        assert!(!file.contains("abcdef") && !file.contains("mira"), "{file}");
    }

    #[test]
    fn a_message_is_one_line_of_limited_length() {
        let dir = tempfile::tempdir().unwrap();
        let log = open(dir.path());

        log.write(Level::Info, &"one\r\n  two\n\nthree\u{1b}[31m");
        log.write(Level::Info, &"ü ".repeat(MAX_MESSAGE_LENGTH));

        let messages = messages(&log);
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0], "one two three [31m");
        assert!(messages[1].ends_with('…'));
        assert!(messages[1].len() < 2 * MAX_MESSAGE_LENGTH);
    }

    #[test]
    fn leaves_out_the_same_message_about_the_same_topic() {
        let dir = tempfile::tempdir().unwrap();
        let log = open(dir.path());

        for (topic, message) in [
            ("engine", "gone"),
            ("engine", "gone"),
            ("connection", "gone"),
            ("engine", "back"),
            ("engine", "gone"),
        ] {
            log.changed(Level::Info, topic, &message);
        }

        assert_eq!(messages(&log), ["gone", "gone", "back", "gone"]);
    }

    #[test]
    fn goes_on_when_the_file_can_be_written_again() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("data");
        // Nothing can be written into a folder that is a file.
        fs::write(&folder, "").unwrap();
        let log = open(&folder);
        log.write(Level::Info, &"lost");
        log.write(Level::Info, &"lost too");
        log.flush();
        assert_eq!(log.read(), "");

        fs::remove_file(&folder).unwrap();
        log.write(Level::Info, &"back");

        assert_eq!(
            messages(&log),
            ["2 messages could not be written before this one", "back"]
        );
    }

    #[test]
    fn does_not_write_on_in_a_line_that_a_full_disk_cut_off() {
        let dir = tempfile::tempdir().unwrap();
        let log = open(dir.path());
        log.write(Level::Info, &"whole");
        log.flush();
        let file = dir.path().join(FILE);
        let cut = fs::read_to_string(&file).unwrap() + "2026-12-24T09:15:02Z info  cut o";
        fs::remove_file(&file).unwrap();
        fs::create_dir(&file).unwrap();
        log.write(Level::Info, &"lost");
        log.flush();
        fs::remove_dir(&file).unwrap();
        fs::write(&file, cut).unwrap();

        log.write(Level::Info, &"back");

        assert_eq!(
            messages(&log),
            [
                "whole",
                "cut o",
                "1 message could not be written before this one",
                "back"
            ]
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_disk_that_does_not_answer_does_not_hold_up_the_app() {
        let dir = tempfile::tempdir().unwrap();
        // Opening a pipe that nobody reads waits forever.
        let made = std::process::Command::new("mkfifo")
            .arg(dir.path().join(FILE))
            .status()
            .unwrap();
        assert!(made.success());
        let log = open(dir.path());
        let started = Instant::now();

        for number in 0..3 * MAX_WAITING {
            log.write(Level::Info, &number);
        }
        log.flush();

        assert!(started.elapsed() < 5 * FLUSH_TIMEOUT);
    }
}
