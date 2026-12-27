//! Follows the log of a job from its container's start until its end, whether or not the window
//! shows it: the runner deletes a step's page as soon as the step is over.
//!
//! The job never waits for this, and no error here is an error of the job.

use super::frames::{FrameReader, MAX_CHUNK_BYTES};
use super::store::JobLogs;
use crate::app_log;
use crate::executor::{CacheAccess, ContainerError, ContainerSpec, Containers};
use bollard::container::LogOutput;
use bollard::exec::{CreateExecOptions, StartExecResults};
use bollard::Docker;
use futures_util::stream::BoxStream;
use futures_util::StreamExt;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;
use tokio::task::JoinHandle;

/// How long the rest of a log may take to arrive once the container has ended.
const LAST_LINES_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct LogSourceError(pub String);

/// What the script in the container sends, until the container ends.
pub type LogOutputStream = BoxStream<'static, Result<Vec<u8>, LogSourceError>>;

/// Reads the log files in a running container.
pub trait LogSource: Send + Sync {
    fn open(
        &self,
        container: &str,
    ) -> impl Future<Output = Result<LogOutputStream, LogSourceError>> + Send;
}

/// Containers whose jobs are followed. Everything else is up to `containers`.
pub struct Followed<C, S> {
    containers: C,
    source: Arc<S>,
    logs: Arc<JobLogs>,
    job_id: u64,
    /// The container of the job itself, as opposed to the one that downloads the runner.
    job_container: Mutex<Option<String>>,
    following: Mutex<Option<JoinHandle<()>>>,
    on_start: Box<dyn Fn() + Send + Sync>,
}

impl<C, S> Followed<C, S> {
    pub fn new(containers: C, source: S, logs: Arc<JobLogs>, job_id: u64) -> Self {
        Self {
            containers,
            source: Arc::new(source),
            logs,
            job_id,
            job_container: Mutex::default(),
            following: Mutex::default(),
            on_start: Box::new(|| {}),
        }
    }

    /// `heard` is called once the container of the job itself has started.
    pub fn on_start(self, heard: impl Fn() + Send + Sync + 'static) -> Self {
        Self {
            on_start: Box::new(heard),
            ..self
        }
    }

    fn is_job(&self, id: &str) -> bool {
        lock(&self.job_container).as_deref() == Some(id)
    }
}

impl<C: Containers, S: LogSource + 'static> Containers for Followed<C, S> {
    async fn create(&self, spec: &ContainerSpec) -> Result<String, ContainerError> {
        let id = self.containers.create(spec).await?;
        // Only the container of the job may not write to the runner's files.
        if spec.runner_cache == CacheAccess::ReadOnly {
            *lock(&self.job_container) = Some(id.clone());
        }
        Ok(id)
    }

    async fn start(&self, id: &str) -> Result<(), ContainerError> {
        self.containers.start(id).await?;
        if self.is_job(id) {
            self.logs.begin(self.job_id);
            let (source, logs) = (self.source.clone(), self.logs.clone());
            let following = tokio::spawn(follow(source, id.into(), logs, self.job_id));
            *lock(&self.following) = Some(following);
            (self.on_start)();
        }
        Ok(())
    }

    async fn wait(&self, id: &str) -> Result<i64, ContainerError> {
        self.containers.wait(id).await
    }

    async fn remove(&self, id: &str) -> Result<(), ContainerError> {
        let following = lock(&self.following).take();
        if let Some(mut following) = following {
            let ends = tokio::time::timeout(LAST_LINES_TIMEOUT, &mut following);
            if ends.await.is_err() {
                following.abort();
                self.logs.break_off(self.job_id);
            }
            self.logs.end(self.job_id);
        }
        self.containers.remove(id).await
    }
}

fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value.lock().unwrap_or_else(PoisonError::into_inner)
}

async fn follow(source: Arc<impl LogSource>, container: String, logs: Arc<JobLogs>, job_id: u64) {
    if let Err(error) = read(&*source, &container, &logs, job_id).await {
        app_log::warn(format_args!(
            "job {job_id}: its log can't be followed, {error}"
        ));
        logs.break_off(job_id);
    }
    logs.end(job_id);
}

async fn read(
    source: &impl LogSource,
    container: &str,
    logs: &JobLogs,
    job_id: u64,
) -> Result<(), LogSourceError> {
    let mut output = source.open(container).await?;
    let mut reader = FrameReader::default();
    while let Some(bytes) = output.next().await {
        let frames = reader.push(&bytes?);
        for frame in frames.map_err(|error| LogSourceError(error.to_string()))? {
            logs.add(job_id, &frame);
        }
    }
    Ok(())
}

/// Reads the logs with a script that the engine starts in the job's container.
pub struct DockerLogs {
    docker: Docker,
}

impl DockerLogs {
    pub fn new(docker: Docker) -> Self {
        Self { docker }
    }
}

/// The script for the container. It needs only what a job's image has anyway.
fn script() -> String {
    include_str!("follow.sh").replace("MAX_CHUNK_BYTES", &MAX_CHUNK_BYTES.to_string())
}

impl From<bollard::errors::Error> for LogSourceError {
    fn from(error: bollard::errors::Error) -> Self {
        Self(error.to_string())
    }
}

impl LogSource for DockerLogs {
    async fn open(&self, container: &str) -> Result<LogOutputStream, LogSourceError> {
        let options = CreateExecOptions {
            attach_stdout: Some(true),
            cmd: Some(vec!["/bin/sh".to_string(), "-c".into(), script()]),
            ..Default::default()
        };
        let exec = self.docker.create_exec(container, options).await?;
        match self.docker.start_exec(&exec.id, None).await? {
            StartExecResults::Attached { output, .. } => Ok(output
                .filter_map(|part| async {
                    match part {
                        Ok(LogOutput::StdOut { message }) => Some(Ok(message.to_vec())),
                        Ok(_) => None,
                        // The app logs this error, and the engine's own words might quote the log.
                        Err(_) => Some(Err(LogSourceError("the connection broke".into()))),
                    }
                })
                .boxed()),
            StartExecResults::Detached => Err(LogSourceError("the script didn't start".into())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::job_log::{Frame, JobLogView, LogState, StepState, WantedLines};
    use futures_util::stream;
    use std::io::Read;
    use std::path::Path;
    use std::process::{Child, ChildStdout, Command, Stdio};

    const JOB_ID: u64 = 7;
    const STEP: &[u8] =
        b"[2026-12-24 09:47:37Z INFO StepsRunner] Processing step: DisplayName='Build'\n";

    struct FakeContainers;

    impl Containers for FakeContainers {
        async fn create(&self, spec: &ContainerSpec) -> Result<String, ContainerError> {
            Ok(spec.name.clone())
        }
        async fn start(&self, _id: &str) -> Result<(), ContainerError> {
            Ok(())
        }
        async fn wait(&self, _id: &str) -> Result<i64, ContainerError> {
            Ok(0)
        }
        async fn remove(&self, _id: &str) -> Result<(), ContainerError> {
            Ok(())
        }
    }

    enum FakeSource {
        /// The container ends after these pieces.
        Ends(Vec<Vec<u8>>),
        /// The engine never says that the container ended.
        Hangs(Vec<Vec<u8>>),
        /// The connection to the engine is lost after these pieces.
        Breaks(Vec<Vec<u8>>),
        Fails,
    }

    impl LogSource for FakeSource {
        async fn open(&self, _container: &str) -> Result<LogOutputStream, LogSourceError> {
            let pieces = |pieces: &Vec<Vec<u8>>| stream::iter(pieces.clone().into_iter().map(Ok));
            match self {
                Self::Ends(sent) => Ok(pieces(sent).boxed()),
                Self::Hangs(sent) => Ok(pieces(sent).chain(stream::pending()).boxed()),
                Self::Breaks(sent) => {
                    let error = Err(LogSourceError("the connection broke".into()));
                    Ok(pieces(sent).chain(stream::iter([error])).boxed())
                }
                Self::Fails => Err(LogSourceError("no such container".into())),
            }
        }
    }

    fn trace(content: &[u8]) -> Vec<u8> {
        let header = format!("trace Worker_1.log {}\n", content.len());
        [header.as_bytes(), content].concat()
    }

    fn spec(runner_cache: CacheAccess) -> ContainerSpec {
        ContainerSpec {
            name: "container".into(),
            image: String::new(),
            command: Vec::new(),
            env: Vec::new(),
            labels: Default::default(),
            runner_cache,
            caches: Vec::new(),
        }
    }

    /// Runs a container to its end, and returns the log that is left.
    async fn run(source: FakeSource, runner_cache: CacheAccess) -> Option<JobLogView> {
        let logs = Arc::new(JobLogs::default());
        let containers = Followed::new(FakeContainers, source, logs.clone(), JOB_ID);
        let id = containers.create(&spec(runner_cache)).await.unwrap();
        containers.start(&id).await.unwrap();
        assert_eq!(containers.wait(&id).await.unwrap(), 0);
        containers.remove(&id).await.unwrap();
        logs.view(JOB_ID, WantedLines::default())
    }

    #[tokio::test]
    async fn keeps_the_log_of_a_job_whose_container_is_gone() {
        let log = run(FakeSource::Ends(vec![trace(STEP)]), CacheAccess::ReadOnly).await;

        let log = log.unwrap();
        assert_eq!(log.state, LogState::Ended);
        assert!(!log.is_incomplete);
        assert_eq!(log.steps[0].state, StepState::Unknown);
    }

    #[tokio::test(start_paused = true)]
    async fn says_when_the_end_of_a_log_never_came() {
        let hangs = FakeSource::Hangs(vec![trace(STEP)]);
        let breaks = FakeSource::Breaks(vec![trace(STEP)]);
        for source in [hangs, breaks] {
            let log = run(source, CacheAccess::ReadOnly).await.unwrap();

            assert_eq!(log.state, LogState::Ended);
            assert!(log.is_incomplete);
        }
    }

    #[tokio::test]
    async fn does_not_follow_the_container_that_downloads_the_runner() {
        let source = FakeSource::Ends(vec![trace(STEP)]);

        assert_eq!(run(source, CacheAccess::ReadWrite).await, None);
    }

    #[tokio::test(start_paused = true)]
    async fn a_job_does_not_wait_for_a_log_that_hangs() {
        let source = FakeSource::Hangs(vec![trace(STEP)]);
        let began = tokio::time::Instant::now();

        let log = run(source, CacheAccess::ReadOnly).await;

        assert_eq!(began.elapsed(), LAST_LINES_TIMEOUT);
        assert_eq!(log.unwrap().state, LogState::Ended);
    }

    #[tokio::test]
    async fn a_job_goes_on_without_its_log() {
        let nonsense = FakeSource::Ends(vec![b"sh: not found\n".to_vec()]);
        for source in [FakeSource::Fails, nonsense] {
            let log = run(source, CacheAccess::ReadOnly).await;

            assert_eq!(log.unwrap().state, LogState::Unavailable);
        }
    }

    /// Runs the script on this machine, with `tmp` in place of the container's `/tmp`.
    fn run_script(tmp: &Path) -> Child {
        let script = script().replace("/tmp/", &format!("{}/", tmp.display()));
        Command::new("sh")
            .args(["-c", &script])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap()
    }

    /// What the script sends. It waits whenever nobody reads on.
    struct Sent {
        output: ChildStdout,
        reader: FrameReader,
        frames: Vec<Frame>,
    }

    impl Sent {
        fn by(script: &mut Child) -> Self {
            Self {
                output: script.stdout.take().unwrap(),
                reader: FrameReader::default(),
                frames: Vec::new(),
            }
        }

        fn read_until(&mut self, is_enough: impl Fn(&[Frame]) -> bool) {
            let mut bytes = vec![0; MAX_CHUNK_BYTES];
            while !is_enough(&self.frames) {
                let size = self.output.read(&mut bytes).unwrap();
                assert_ne!(size, 0, "the script ended");
                self.frames
                    .extend(self.reader.push(&bytes[..size]).unwrap());
            }
        }
    }

    /// Everything that the script sends up to the end of the page `last`.
    fn frames_until_end(script: &mut Child, last: &str) -> Vec<Frame> {
        let mut sent = Sent::by(script);
        sent.read_until(|frames| frames.contains(&Frame::PageEnd(last.into())));
        sent.frames
    }

    #[test]
    fn a_page_that_comes_and_goes_while_the_script_is_busy_is_not_missed() {
        const PIECES: usize = 20;
        let tmp = tempfile::tempdir().unwrap();
        let diag = tmp.path().join("backyard-ci-runner.x/_diag");
        std::fs::create_dir_all(diag.join("pages")).unwrap();
        std::fs::write(
            diag.join("Worker_1.log"),
            "x".repeat(PIECES * MAX_CHUNK_BYTES),
        )
        .unwrap();
        let has_pieces = |frames: &[Frame], count: usize| {
            let is_piece = |frame: &&Frame| matches!(frame, Frame::Trace(_));
            frames.iter().filter(is_piece).count() >= count
        };
        let mut script = run_script(tmp.path());
        let mut sent = Sent::by(&mut script);

        sent.read_until(|frames| has_pieces(frames, 1));
        let quick = diag.join("pages/t_a_1.log");
        std::fs::write(&quick, "short life\n").unwrap();
        sent.read_until(|frames| has_pieces(frames, 5));
        std::fs::remove_file(&quick).unwrap();
        // The script looks for pages once more before it comes to this one.
        std::fs::write(diag.join("pages/t_b_1.log"), "").unwrap();
        std::fs::write(diag.join("pages/t_b_2.log"), "").unwrap();
        sent.read_until(|frames| frames.contains(&Frame::PageEnd("t_b_1.log".into())));
        script.kill().unwrap();
        script.wait().unwrap();

        let page = Frame::Page("t_a_1.log".into(), b"short life\n".to_vec());
        assert!(sent.frames.contains(&page));
    }

    #[test]
    fn pages_come_in_order_also_if_one_between_them_was_missed() {
        let tmp = tempfile::tempdir().unwrap();
        let pages = tmp.path().join("backyard-ci-runner.x/_diag/pages");
        std::fs::create_dir_all(&pages).unwrap();
        let long = "x".repeat(3 * MAX_CHUNK_BYTES);
        for (page, text) in [(1, &*long), (2, "two\n"), (4, "four\n"), (5, "")] {
            std::fs::write(pages.join(format!("t_a_{page}.log")), text).unwrap();
        }

        let mut script = run_script(tmp.path());
        let frames = frames_until_end(&mut script, "t_a_4.log");
        script.kill().unwrap();
        script.wait().unwrap();

        let names = frames.iter().filter_map(|frame| match frame {
            Frame::Page(name, _) => Some(name.as_str()),
            _ => None,
        });
        let mut names: Vec<_> = names.collect();
        names.dedup();
        assert_eq!(names, ["t_a_1.log", "t_a_2.log", "t_a_4.log"]);
    }

    #[test]
    fn many_waiting_pages_come_in_order_up_to_the_last_line() {
        const PAGES: usize = 12;
        const LINES: usize = 9_000;
        let tmp = tempfile::tempdir().unwrap();
        let pages = tmp.path().join("backyard-ci-runner.x/_diag/pages");
        std::fs::create_dir_all(&pages).unwrap();
        let text = "x".repeat(40);
        for page in 0..PAGES {
            let lines = (page * LINES..(page + 1) * LINES).map(|n| format!("{n} {text}\n"));
            let file = pages.join(format!("t_a_{}.log", page + 1));
            std::fs::write(file, lines.collect::<String>()).unwrap();
        }
        // The next page says that the last one with lines is complete.
        std::fs::write(pages.join(format!("t_a_{}.log", PAGES + 1)), "").unwrap();

        let mut script = run_script(tmp.path());
        let frames = frames_until_end(&mut script, &format!("t_a_{PAGES}.log"));
        script.kill().unwrap();
        script.wait().unwrap();

        let logs = JobLogs::default();
        logs.begin(JOB_ID);
        for frame in &frames {
            logs.add(JOB_ID, frame);
        }
        let shown = logs.view(
            JOB_ID,
            WantedLines {
                step: Some(0),
                from: None,
            },
        );
        let shown = shown.unwrap().shown.unwrap();
        assert_eq!(shown.first as usize + shown.lines.len(), PAGES * LINES);
        for (number, line) in (shown.first..).zip(&shown.lines) {
            assert_eq!(line.text, format!("{number} {text}"));
        }
    }

    fn wait_until(is_done: impl Fn() -> bool) {
        for _ in 0..500 {
            if is_done() {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("it took too long");
    }

    #[test]
    fn a_page_that_is_over_while_the_disk_is_full_comes_once_there_is_room() {
        let tmp = tempfile::tempdir().unwrap();
        let pages = tmp.path().join("backyard-ci-runner.x/_diag/pages");
        std::fs::create_dir_all(&pages).unwrap();
        let page = pages.join("t_a_1.log");
        std::fs::write(&page, "").unwrap();
        let mut script = run_script(tmp.path());
        let keep = || {
            let mut entries = std::fs::read_dir(tmp.path()).unwrap().flatten();
            entries.find(|entry| {
                let name = entry.file_name();
                name.to_string_lossy().starts_with("backyard-ci-log.")
            })
        };
        wait_until(|| keep().is_some_and(|keep| keep.path().join("t_a_1.log.sent").exists()));

        // Writing the next piece fails, as it does on a full disk.
        let piece = keep().unwrap().path().join("piece");
        std::fs::create_dir(&piece).unwrap();
        std::fs::write(&page, "last words\n").unwrap();
        std::fs::remove_file(&page).unwrap();
        std::thread::sleep(Duration::from_secs(1));
        std::fs::remove_dir(&piece).unwrap();

        let frames = frames_until_end(&mut script, "t_a_1.log");
        script.kill().unwrap();
        script.wait().unwrap();
        let sent = Frame::Page("t_a_1.log".into(), b"last words\n".to_vec());
        assert!(frames.contains(&sent), "{frames:?}");
    }
}
