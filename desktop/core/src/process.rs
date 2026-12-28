//! Runs a program for a limited time, and leaves none of its processes behind.

use crate::engine_start::search_path;
use std::path::Path;
use std::process::{ExitStatus, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::Notify;

#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub time: Duration,
    /// In bytes, for each of the two outputs.
    pub output: usize,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Ended {
    pub is_success: bool,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum RunError {
    TimedOut,
    Stopped,
    TooMuchOutput,
    Io(String),
}

impl From<std::io::Error> for RunError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error.to_string())
    }
}

/// Starts the user's own `program` as if the user had started it, without a window. It can be a
/// script that starts other programs.
pub fn command(program: &Path) -> Command {
    let mut command = Command::new(program);
    #[cfg(target_os = "linux")]
    if let Some(app_image) = crate::app_image::AppImage::running() {
        app_image.restore_environment(command.as_std_mut());
    }
    #[cfg(windows)]
    command.creation_flags(crate::engine_start::CREATE_NO_WINDOW);
    command.env("PATH", search_path(program));
    command
}

/// Ends a program from outside, now or as soon as it starts.
#[derive(Default)]
pub struct Stop {
    state: Mutex<State>,
    stopped: Notify,
}

#[derive(Default)]
struct State {
    is_stopped: bool,
    /// The first of the processes that run right now.
    process: Option<u32>,
}

impl Stop {
    /// Doesn't wait for anything, so it also works while the app quits.
    pub fn stop(&self) {
        let mut state = self.state.lock().unwrap();
        state.is_stopped = true;
        end_process(&mut state);
        self.stopped.notify_one();
    }

    fn end_process(&self) {
        end_process(&mut self.state.lock().unwrap());
    }

    fn is_stopped(&self) -> bool {
        self.state.lock().unwrap().is_stopped
    }

    fn started(&self, process: Option<u32>) {
        let mut state = self.state.lock().unwrap();
        state.process = process;
        if state.is_stopped {
            end_process(&mut state);
        }
    }
}

fn end_process(state: &mut State) {
    if let Some(process) = state.process.take() {
        kill_tree(process);
    }
}

/// Ends the program however the caller stops waiting for it.
struct EndsProcess<'a>(&'a Stop);

impl Drop for EndsProcess<'_> {
    fn drop(&mut self) {
        self.0.end_process();
    }
}

/// Gives the program `input` and waits until it ends.
pub async fn run(
    mut command: Command,
    input: &str,
    limits: &Limits,
    stop: &Stop,
) -> Result<Ended, RunError> {
    if stop.is_stopped() {
        return Err(RunError::Stopped);
    }
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    // Its own group, so that its children can be ended with it.
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command.spawn()?;
    stop.started(child.id());
    let _ends = EndsProcess(stop);

    let mut stdin = child.stdin.take().expect("is a pipe");
    let stdout = child.stdout.take().expect("is a pipe");
    let stderr = child.stderr.take().expect("is a pipe");
    let write = async move {
        // A program that ends early doesn't read everything. What it says about that matters more.
        let _ = stdin.write_all(input.as_bytes()).await;
        let _ = stdin.shutdown().await;
        Ok(())
    };
    let wait = async {
        let status = child.wait().await;
        // Children that still hold on to the output would keep the reading below from ending.
        stop.end_process();
        Ok::<ExitStatus, RunError>(status?)
    };
    let work = async {
        tokio::try_join!(
            write,
            read(stdout, limits.output),
            read(stderr, limits.output),
            wait
        )
    };
    let ((), stdout, stderr, status) = tokio::select! {
        () = stop.stopped.notified() => return Err(RunError::Stopped),
        () = tokio::time::sleep(limits.time) => return Err(RunError::TimedOut),
        done = work => done?,
    };
    if stop.is_stopped() {
        return Err(RunError::Stopped);
    }
    Ok(Ended {
        is_success: status.success(),
        stdout,
        stderr,
    })
}

async fn read(output: impl AsyncRead + Unpin, limit: usize) -> Result<Vec<u8>, RunError> {
    let mut text = vec![];
    let mut output = output.take(limit as u64 + 1);
    output.read_to_end(&mut text).await?;
    if text.len() > limit {
        return Err(RunError::TooMuchOutput);
    }
    Ok(text)
}

#[cfg(unix)]
fn kill_tree(process: u32) {
    let group = i32::try_from(process).ok();
    if let Some(group) = group.and_then(rustix::process::Pid::from_raw) {
        let _ = rustix::process::kill_process_group(group, rustix::process::Signal::KILL);
    }
}

#[cfg(windows)]
fn kill_tree(process: u32) {
    use std::os::windows::process::CommandExt;
    let _ = std::process::Command::new("taskkill")
        .args(["/T", "/F", "/PID", &process.to_string()])
        .creation_flags(crate::engine_start::CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}
