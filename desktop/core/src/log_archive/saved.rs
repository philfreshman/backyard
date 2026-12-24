//! The files of the saved logs: one for each job, in a folder of their own. Their names are made
//! of the job's ID only, so nothing that came from GitHub is in a path.

use super::transcript::Transcript;
use crate::job_log::LogLine;
use crate::redact;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};

/// What all saved logs together may take. The oldest go first.
pub const MAX_TOTAL_BYTES: u64 = 500 * 1000 * 1000;

const EXTENSION: &str = "json";
/// A log that isn't whole yet has this one.
const UNFINISHED_EXTENSION: &str = "tmp";

/// None of the texts has anything of a log in it, because errors go to the app's own log.
#[derive(Debug, thiserror::Error)]
pub enum SavedLogError {
    #[error("{0}")]
    Io(#[from] io::Error),
    #[error("the file is damaged")]
    Damaged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SavedFile {
    pub job_id: u64,
    pub bytes: u64,
}

pub struct SavedLogs {
    folder: PathBuf,
    max_total_bytes: u64,
}

impl SavedLogs {
    pub fn new(folder: impl Into<PathBuf>) -> Self {
        Self {
            folder: folder.into(),
            max_total_bytes: MAX_TOTAL_BYTES,
        }
    }

    #[cfg(test)]
    pub(super) fn with_limit(folder: impl Into<PathBuf>, max_total_bytes: u64) -> Self {
        Self {
            folder: folder.into(),
            max_total_bytes,
        }
    }

    /// Writes then renames, so a crash never leaves half a log under the name of a whole one.
    pub fn save(&self, job_id: u64, log: Transcript) -> Result<(), SavedLogError> {
        create_private_folder(&self.folder)?;
        let unfinished = self.path(job_id).with_extension(UNFINISHED_EXTENSION);
        let saved = write_private(&unfinished, &without_known_secrets(log))
            .and_then(|()| fs::rename(&unfinished, self.path(job_id)));
        if saved.is_err() {
            // Most likely the disk is full.
            let _ = fs::remove_file(&unfinished);
        }
        Ok(saved?)
    }

    /// The log of a job, or `None` if there is none.
    pub fn read(&self, job_id: u64) -> Result<Option<Transcript>, SavedLogError> {
        match fs::read(self.path(job_id)) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|_| SavedLogError::Damaged),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    /// The saved logs there are. Someone else may have deleted some, so nobody remembers them.
    pub fn files(&self) -> io::Result<Vec<SavedFile>> {
        let mut files = Vec::new();
        for path in self.paths()? {
            let Some(job_id) = job_of(&path, EXTENSION) else {
                continue;
            };
            // It may be gone by now.
            if let Ok(metadata) = fs::metadata(&path) {
                let bytes = metadata.len();
                files.push(SavedFile { job_id, bytes });
            }
        }
        Ok(files)
    }

    /// Deletes what is too old, what has no job in the history any more, and then the oldest logs
    /// until the rest fits. `times` says when each job ended, in ms. `oldest` is the time from
    /// which on logs stay.
    pub fn tidy(&self, times: &HashMap<u64, u64>, oldest: Option<u64>) -> io::Result<()> {
        let is_kept = |time: u64| oldest.is_none_or(|oldest| time >= oldest);
        let (mut kept, mut unwanted) = (Vec::new(), Vec::new());
        for file in self.files()? {
            match times.get(&file.job_id) {
                Some(time) if is_kept(*time) => kept.push((*time, file)),
                _ => unwanted.push(file),
            }
        }
        kept.sort_by_key(|(time, file)| (*time, file.job_id));
        let mut total: u64 = kept.iter().map(|(_, file)| file.bytes).sum();
        for (_, file) in kept {
            if total <= self.max_total_bytes {
                break;
            }
            total -= file.bytes;
            unwanted.push(file);
        }
        self.remove_unfinished().and(self.remove_all(&unwanted))
    }

    /// Deletes the logs, and nothing else that may be in the folder.
    pub fn delete_all(&self) -> io::Result<()> {
        let files = self.files()?;
        self.remove_unfinished().and(self.remove_all(&files))
    }

    fn paths(&self) -> io::Result<Vec<PathBuf>> {
        match fs::read_dir(&self.folder) {
            Ok(entries) => entries.map(|entry| Ok(entry?.path())).collect(),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(error) => Err(error),
        }
    }

    /// Removes what a crash left.
    fn remove_unfinished(&self) -> io::Result<()> {
        for path in self.paths()? {
            if job_of(&path, UNFINISHED_EXTENSION).is_some() {
                fs::remove_file(path)?;
            }
        }
        Ok(())
    }

    /// One that can't be deleted doesn't keep the others.
    fn remove_all(&self, files: &[SavedFile]) -> io::Result<()> {
        let results = files.iter().map(|file| self.remove(file.job_id));
        results.fold(Ok(()), Result::and)
    }

    fn remove(&self, job_id: u64) -> io::Result<()> {
        match fs::remove_file(self.path(job_id)) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        }
    }

    fn path(&self, job_id: u64) -> PathBuf {
        self.folder.join(format!("{job_id}.{EXTENSION}"))
    }
}

/// The job whose file this is, if it is one of the app's own.
fn job_of(path: &Path, extension: &str) -> Option<u64> {
    let job_id: u64 = path.file_stem()?.to_str()?.parse().ok()?;
    let name = path.file_name()?.to_str()?;
    (name == format!("{job_id}.{extension}")).then_some(job_id)
}

/// The runner hides the secrets of the workflow. It doesn't know those of the app, such as its own
/// credential, which a step can read from the container.
fn without_known_secrets(mut log: Transcript) -> Transcript {
    for step in &mut log.steps {
        if let Some(name) = &mut step.name {
            *name = redact::lines_without_known_secrets(name);
        }
        hide_known_secrets(&mut step.lines);
    }
    log
}

/// Looks at all lines as one text, because a secret can be broken into lines.
fn hide_known_secrets(lines: &mut [LogLine]) {
    let texts: Vec<_> = lines.iter().map(|line| line.text.as_str()).collect();
    let text = texts.join("\n");
    let shown = redact::lines_without_known_secrets(&text);
    // Nearly always there is nothing to hide.
    if shown == text {
        return;
    }
    for (line, shown) in lines.iter_mut().zip(shown.split('\n')) {
        line.text = shown.into();
    }
}

fn write_private(path: &Path, log: &Transcript) -> io::Result<()> {
    let mut file = BufWriter::new(create_private(path)?);
    serde_json::to_writer(&mut file, log)?;
    file.flush()?;
    // The content must be on disk before the file gets its name.
    file.get_ref().sync_all()
}

/// Only the user may read what their jobs print. On Windows, the folder of the app already sees to that.
#[cfg(unix)]
fn create_private(path: &Path) -> io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    // A file that is already there would keep its permissions.
    if path.exists() {
        fs::remove_file(path)?;
    }
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true).mode(0o600).open(path)
}

#[cfg(not(unix))]
fn create_private(path: &Path) -> io::Result<File> {
    File::create(path)
}

#[cfg(unix)]
fn create_private_folder(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    let mut folder = fs::DirBuilder::new();
    folder.recursive(true).mode(0o700).create(path)
}

#[cfg(not(unix))]
fn create_private_folder(path: &Path) -> io::Result<()> {
    fs::create_dir_all(path)
}

#[cfg(test)]
mod tests {
    use super::super::transcript::tests::{line, step, transcript};
    use super::*;
    use crate::job_log::StepState::{Failed, Succeeded};
    use tempfile::TempDir;

    const NO_LIMIT: u64 = u64::MAX;

    fn saved_logs(max_total_bytes: u64) -> (TempDir, SavedLogs) {
        let dir = tempfile::tempdir().unwrap();
        let logs = SavedLogs::with_limit(dir.path().join("logs"), max_total_bytes);
        (dir, logs)
    }

    fn small_log() -> Transcript {
        transcript(vec![step("Build", Succeeded, &["done"])])
    }

    fn job_ids(logs: &SavedLogs) -> Vec<u64> {
        let mut ids: Vec<_> = logs
            .files()
            .unwrap()
            .iter()
            .map(|file| file.job_id)
            .collect();
        ids.sort_unstable();
        ids
    }

    #[test]
    fn gives_back_what_it_saved() {
        let (_dir, logs) = saved_logs(NO_LIMIT);
        let mut log = transcript(vec![
            step(
                "Prüfung",
                Failed,
                &["##[error]\u{1b}[31mno\u{1b}[0m \"x\"", ""],
            ),
            step("Later", Succeeded, &[]),
        ]);
        log.is_complete = false;
        log.steps[0].first = 7;
        log.steps[0].lines[0].at = Some(1_798_105_657_527);

        logs.save(415, log.clone()).unwrap();

        assert_eq!(logs.read(415).unwrap(), Some(log));
        assert_eq!(logs.read(416).unwrap(), None);
    }

    #[test]
    fn saves_the_later_log_of_the_same_job_over_the_earlier_one() {
        let (_dir, logs) = saved_logs(NO_LIMIT);
        let later = transcript(vec![step("Test", Failed, &["later"])]);

        logs.save(415, small_log()).unwrap();
        logs.save(415, later.clone()).unwrap();

        assert_eq!(logs.read(415).unwrap(), Some(later));
        assert_eq!(job_ids(&logs), [415]);
    }

    #[test]
    fn says_that_a_file_is_damaged() {
        let (dir, logs) = saved_logs(NO_LIMIT);
        logs.save(415, small_log()).unwrap();
        let path = dir.path().join("logs/415.json");
        let whole = fs::read(&path).unwrap();
        fs::write(&path, &whole[..whole.len() / 2]).unwrap();

        assert!(matches!(logs.read(415), Err(SavedLogError::Damaged)));
        assert!(!SavedLogError::Damaged.to_string().contains("Build"));
    }

    #[cfg(unix)]
    #[test]
    fn only_the_user_can_read_the_files() {
        use std::os::unix::fs::PermissionsExt;
        let (dir, logs) = saved_logs(NO_LIMIT);
        logs.save(415, small_log()).unwrap();

        let mode = |path: &str| {
            let metadata = fs::metadata(dir.path().join(path)).unwrap();
            metadata.permissions().mode() & 0o777
        };

        assert_eq!(mode("logs"), 0o700);
        assert_eq!(mode("logs/415.json"), 0o600);
    }

    #[test]
    fn hides_the_secrets_of_the_app_before_anything_is_written() {
        let (dir, logs) = saved_logs(NO_LIMIT);
        redact::remember("correct-horse/batteries+pin");
        let log = transcript(vec![step(
            "Print correct-horse/batteries+pin",
            Succeeded,
            &[
                "env: correct-horse/batteries+pin",
                "see https://example.test/page?of=the-user",
            ],
        )]);

        logs.save(415, log).unwrap();

        let file = fs::read_to_string(dir.path().join("logs/415.json")).unwrap();
        assert!(!file.contains("batteries"), "{file}");
        let saved = logs.read(415).unwrap().unwrap();
        assert_eq!(saved.steps[0].lines[0], line("env: [hidden]"));
        // What only looks like a secret is part of the log, as on GitHub.
        assert_eq!(
            saved.steps[0].lines[1],
            line("see https://example.test/page?of=the-user")
        );
    }

    #[test]
    fn hides_a_secret_of_the_app_that_is_broken_into_short_lines() {
        let (_dir, logs) = saved_logs(NO_LIMIT);
        redact::remember("a-quiet-river/runs+below/the-old-mill");
        // Far enough into the log to show that every line keeps its number.
        let mut lines = vec!["fine"; 995];
        lines.extend([
            "a-quiet-r",
            "iver/runs",
            "+below/th",
            "e-old-mil",
            "l",
            "after",
        ]);

        logs.save(415, transcript(vec![step("Print", Succeeded, &lines)]))
            .unwrap();

        let saved = logs.read(415).unwrap().unwrap();
        let saved: Vec<_> = saved.steps[0].lines.iter().map(|l| &*l.text).collect();
        assert_eq!(saved.len(), lines.len());
        assert_eq!(saved[994], "fine");
        assert_eq!(saved[995..998], ["[hidden]"; 3]);
        // The last characters of a secret can stay.
        assert_eq!(saved[998..1000], ["[hidden]l", "l"]);
        assert_eq!(saved[1000], "after");
    }

    #[test]
    fn deletes_logs_that_are_too_old_or_have_no_job() {
        let (_dir, logs) = saved_logs(NO_LIMIT);
        for job_id in 1..=4 {
            logs.save(job_id, small_log()).unwrap();
        }
        let times = HashMap::from([(1, 99), (2, 100), (3, 101)]);

        logs.tidy(&times, Some(100)).unwrap();

        assert_eq!(job_ids(&logs), [2, 3]);
    }

    #[test]
    fn age_does_not_matter_while_nobody_knows_how_long_logs_stay() {
        let (_dir, logs) = saved_logs(NO_LIMIT);
        logs.save(1, small_log()).unwrap();

        logs.tidy(&HashMap::from([(1, 0)]), None).unwrap();

        assert_eq!(job_ids(&logs), [1]);
    }

    #[test]
    fn deletes_the_oldest_logs_until_the_rest_fits() {
        let (_dir, unlimited) = saved_logs(NO_LIMIT);
        unlimited.save(1, small_log()).unwrap();
        let size = unlimited.files().unwrap()[0].bytes;
        let (_dir, logs) = saved_logs(2 * size);
        for job_id in 1..=4 {
            logs.save(job_id, small_log()).unwrap();
        }
        let times = HashMap::from([(1, 40), (2, 10), (3, 30), (4, 20)]);

        logs.tidy(&times, None).unwrap();

        assert_eq!(job_ids(&logs), [1, 3]);
    }

    #[test]
    fn removes_what_a_crash_left_and_no_file_of_somebody_else() {
        let (dir, logs) = saved_logs(NO_LIMIT);
        logs.save(1, small_log()).unwrap();
        let folder = dir.path().join("logs");
        for name in ["2.tmp", "notes.json", "+3.json", "03.json", "1.txt"] {
            fs::write(folder.join(name), "{").unwrap();
        }
        assert_eq!(job_ids(&logs), [1]);

        logs.delete_all().unwrap();

        let mut left: Vec<_> = fs::read_dir(folder)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        left.sort();
        assert_eq!(left, ["+3.json", "03.json", "1.txt", "notes.json"]);
    }

    #[test]
    fn has_nothing_before_the_first_log() {
        let (_dir, logs) = saved_logs(NO_LIMIT);

        assert!(job_ids(&logs).is_empty());
        logs.tidy(&HashMap::new(), Some(1)).unwrap();
        logs.delete_all().unwrap();
    }
}
