//! Adds an image of the user's choice to the list in Settings, once a job is known to start in it.
//!
//! The check downloads the image and runs one container in it. That gets nothing from this machine:
//! no volumes, no environment and no secrets. It downloads the runner into its own file system,
//! starts it once to ask for its version, and is removed with everything in it, also the
//! volumes that the engine makes if the image asks for some.

use crate::executor::{
    download_script, release_location, remove_container, CacheAccess, ContainerError,
    ContainerSpec, Containers, RefusedJob, COPY_RUNNER, RUNNER_CACHE_PATH, RUNNER_ENVIRONMENT,
};
use crate::image_catalogue::listed_name;
use crate::image_pulls::AppImages;
use crate::image_refusal::Refusal;
use crate::images::{
    ensure, is_valid_reference, short_name, with_default_tag, ImageError, ImageStore,
};
use crate::runner_version::{RunnerVersionError, RunnerVersions};
use crate::settings::{InvalidImage, SettingsError, SettingsFile};
use serde::Serialize;
use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Notify;

const CHECK_CONTAINER: &str = "backyard-ci-image-check";

/// For the container. The runner has about 200 MB, which took more than four minutes in tests.
const TIME_LIMIT: Duration = Duration::from_secs(15 * 60);

/// The engine tells the app nothing but the exit code of a container. These are none that a shell,
/// a signal, `curl` or `tar` end with.
mod exit {
    pub const NOT_ROOT: i64 = 200;
    pub const NO_CURL: i64 = 201;
    pub const NO_TAR: i64 = 202;
    pub const NO_CURL_AND_NO_TAR: i64 = 203;
    pub const NO_GZIP: i64 = 204;
    pub const NO_CERTIFICATES: i64 = 205;
    pub const GITHUB_UNREACHABLE: i64 = 206;
    pub const RUNNER_NOT_DOWNLOADED: i64 = 207;
    pub const RUNNER_DOES_NOT_START: i64 = 208;
    /// What the engine reports if the image has no `/bin/sh`, or none that can be run.
    pub const NO_SHELL: [i64; 2] = [126, 127];
}

/// What became of an image that the user wanted to add.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "name", rename_all = "camelCase")]
pub enum Addition {
    /// By its name in the list.
    Added {
        reference: String,
    },
    AlreadyListed {
        reference: String,
    },
    Cancelled,
    /// The registry doesn't give it out.
    Refused {
        reason: String,
    },
    /// There is none for the processor that the engine runs containers for.
    WrongProcessor,
    Unfit {
        problem: Problem,
    },
}

/// Why no job can start in an image.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Problem {
    NoShell,
    NotRoot,
    NoCurl,
    NoTar,
    NoCurlAndNoTar,
    NoGzip,
    NoCertificates,
    RunnerDoesNotStart,
}

/// Why nobody knows whether a job can start in the image. None of these is the fault of the image,
/// as far as the app can tell.
#[derive(Debug, thiserror::Error)]
pub enum AddError {
    #[error("another image is being checked")]
    Busy,
    #[error(transparent)]
    Settings(#[from] SettingsError),
    #[error(transparent)]
    RunnerVersion(#[from] RunnerVersionError),
    #[error(transparent)]
    Script(#[from] RefusedJob),
    #[error("the download failed: {0}")]
    Download(ImageError),
    #[error("the container for the check didn't run: {0}")]
    Container(#[from] ContainerError),
    #[error("GitHub can't be reached from a container")]
    GithubUnreachable,
    #[error("GitHub's runner couldn't be downloaded and unpacked in a container")]
    RunnerNotDownloaded,
    #[error("the check took longer than {} minutes", TIME_LIMIT.as_secs() / 60)]
    TooSlow,
    #[error("the check ended with the unexpected code {0}")]
    UnexpectedEnd(i64),
}

/// The checks of images, of which only one runs at a time.
pub struct ImageChecks {
    versions: RunnerVersions,
    /// Ends the one that is running.
    running: Mutex<Option<Arc<Notify>>>,
}

impl ImageChecks {
    pub fn new(versions: RunnerVersions) -> Self {
        Self {
            versions,
            running: Mutex::default(),
        }
    }

    /// Can be cancelled from now on, even before the engine is known.
    pub fn begin(&self) -> Result<ImageCheck<'_>, AddError> {
        let mut running = self.running.lock().unwrap();
        if running.is_some() {
            return Err(AddError::Busy);
        }
        let cancelled = Arc::new(Notify::new());
        *running = Some(cancelled.clone());
        Ok(ImageCheck {
            checks: self,
            cancelled,
        })
    }

    pub fn cancel(&self) {
        if let Some(cancelled) = &*self.running.lock().unwrap() {
            cancelled.notify_one();
        }
    }
}

/// Counts as running until it is dropped, however it ends.
pub struct ImageCheck<'a> {
    checks: &'a ImageChecks,
    cancelled: Arc<Notify>,
}

impl Drop for ImageCheck<'_> {
    fn drop(&mut self) {
        *self.checks.running.lock().unwrap() = None;
    }
}

impl ImageCheck<'_> {
    /// Adds the image to the list in `settings` if a job can start in it. An image that is refused
    /// stays on the engine.
    pub async fn add(
        self,
        name: &str,
        settings: &SettingsFile,
        images: AppImages<'_, impl ImageStore>,
        containers: &impl Containers,
    ) -> Result<Addition, AddError> {
        if !is_valid_reference(name) {
            return Err(SettingsError::from(InvalidImage(name.to_string())).into());
        }
        let saved = settings.load().map_err(SettingsError::from)?;
        if let Some(reference) = listed_name(name, &saved.added_images) {
            return Ok(Addition::AlreadyListed { reference });
        }
        saved
            .require_room_for_image()
            .map_err(SettingsError::from)?;
        // Nothing else says that the image is needed, until its container is there.
        let _mark = images.pulls.marks.mark_image(name);
        // Whoever adds an image has chosen it, so its download may use their login.
        let images = images.with_login_for(&BTreeSet::from([name.to_string()]));
        // Checked by the name that jobs will use.
        let addition = self.check(short_name(name), &images, containers).await?;
        if let Addition::Added { reference } = &addition {
            settings.change(|settings| settings.add_image(reference))?;
        }
        Ok(addition)
    }

    async fn check(
        &self,
        reference: String,
        images: &AppImages<'_, impl ImageStore>,
        containers: &impl Containers,
    ) -> Result<Addition, AddError> {
        let download = async {
            // First, since without it the download would be for nothing.
            let version = self.checks.versions.latest().await?;
            let spec = check_spec(&reference, &version)?;
            // Otherwise the image can be found, and be gone before its container is made.
            images.wait_for_removal(&with_default_tag(&reference)).await;
            let ensured = ensure(images, &reference, &|_| {}).await;
            ensured.map_err(AddError::Download)?;
            Ok(spec)
        };
        let downloaded = tokio::select! {
            // A result that is there counts, also if the user cancels at the same time.
            biased;
            downloaded = download => downloaded,
            () = self.cancelled.notified() => return Ok(Addition::Cancelled),
        };
        match downloaded {
            Ok(spec) => run_check(containers, spec, &self.cancelled).await,
            Err(AddError::Download(error)) => refusal(&error).ok_or(AddError::Download(error)),
            Err(error) => Err(error),
        }
    }
}

/// Why there is no such image for the user, if that is what the error says.
fn refusal(error: &ImageError) -> Option<Addition> {
    if let ImageError::Refused(refused) = error {
        let reason = refused.to_string();
        return Some(Addition::Refused { reason });
    }
    match Refusal::of(error)? {
        Refusal::WrongProcessor => Some(Addition::WrongProcessor),
        Refusal::NoAccess | Refusal::RateLimit => None,
    }
}

fn check_spec(reference: &str, runner_version: &str) -> Result<ContainerSpec, RefusedJob> {
    let script = check_script(runner_version)?;
    Ok(ContainerSpec {
        name: CHECK_CONTAINER.into(),
        image: reference.into(),
        command: vec!["/bin/sh".into(), "-c".into(), script],
        env: Vec::new(),
        labels: HashMap::new(),
        runner_cache: CacheAccess::Unmounted,
        caches: Vec::new(),
    })
}

/// Does what the containers of a job do until the runner starts, and has an exit code for each
/// thing that can be missing.
fn check_script(runner_version: &str) -> Result<String, RefusedJob> {
    use exit::*;
    let download = download_script(runner_version)?;
    let release_location = release_location(runner_version);
    Ok(format!(
        r#"set -eu
has() {{ command -v "$1" >/dev/null 2>&1; }}
# Without `id`, nobody knows. The download below fails then if this isn't root.
[ "$(id -u 2>/dev/null || echo 0)" = 0 ] || exit {NOT_ROOT}
if ! has curl; then
  has tar || exit {NO_CURL_AND_NO_TAR}
  exit {NO_CURL}
fi
has tar || exit {NO_TAR}
# Other kinds of `tar` can unpack the runner by themselves.
case "$(tar --version 2>/dev/null)" in
  *"GNU tar"*) has gzip || exit {NO_GZIP} ;;
esac
reached=0
curl -sSI --max-time 60 -o /dev/null https://github.com || reached=$?
case $reached in
  0) ;;
  60 | 77) exit {NO_CERTIFICATES} ;;
  *) exit {GITHUB_UNREACHABLE} ;;
esac
mkdir -p "{RUNNER_CACHE_PATH}" || exit {RUNNER_NOT_DOWNLOADED}
{release_location}
# Not `( ... ) || exit`: that switches `set -e` off in there, so a broken download would go on.
set +e
(
{download}
)
set -e
[ -x "$release/run.sh" ] || exit {RUNNER_NOT_DOWNLOADED}
{COPY_RUNNER}
{RUNNER_ENVIRONMENT}
# `run.sh` also ends without an error if the runner crashes, and there may be no `grep`.
case "$(./run.sh --version)" in
  *"$version"*) ;;
  *) exit {RUNNER_DOES_NOT_START} ;;
esac
"#
    ))
}

/// Runs the container and removes it, however the check ends.
async fn run_check(
    containers: &impl Containers,
    spec: ContainerSpec,
    cancelled: &Notify,
) -> Result<Addition, AddError> {
    // Not cancelled in between: the engine could still create the container afterwards.
    let id = containers.create(&spec).await?;
    let ends = async {
        containers.start(&id).await?;
        containers.wait(&id).await
    };
    let addition = tokio::select! {
        biased;
        code = ends => code.map_err(AddError::from).and_then(|code| verdict(code, &spec.image)),
        () = cancelled.notified() => Ok(Addition::Cancelled),
        () = tokio::time::sleep(TIME_LIMIT) => Err(AddError::TooSlow),
    };
    remove_container(containers, &id, &spec).await;
    addition
}

fn verdict(code: i64, reference: &str) -> Result<Addition, AddError> {
    let problem = match code {
        0 => {
            return Ok(Addition::Added {
                reference: reference.into(),
            })
        }
        exit::NOT_ROOT => Problem::NotRoot,
        exit::NO_CURL => Problem::NoCurl,
        exit::NO_TAR => Problem::NoTar,
        exit::NO_CURL_AND_NO_TAR => Problem::NoCurlAndNoTar,
        exit::NO_GZIP => Problem::NoGzip,
        exit::NO_CERTIFICATES => Problem::NoCertificates,
        exit::RUNNER_DOES_NOT_START => Problem::RunnerDoesNotStart,
        code if exit::NO_SHELL.contains(&code) => Problem::NoShell,
        exit::GITHUB_UNREACHABLE => return Err(AddError::GithubUnreachable),
        exit::RUNNER_NOT_DOWNLOADED => return Err(AddError::RunnerNotDownloaded),
        code => return Err(AddError::UnexpectedEnd(code)),
    };
    Ok(Addition::Unfit { problem })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::EngineId;
    use crate::image_access::ImageAccess;
    use crate::image_catalogue::Processor;
    use crate::image_download::OnProgress;
    use crate::image_pulls::{ImagePulls, PulledFor};
    use crate::images::{ImageContainer, PulledImagesFile, Removal, DEFAULT_IMAGE};
    use crate::registry_login::fakes::no_logins;
    use crate::registry_login::RegistryLogin;
    use std::collections::BTreeMap;
    use std::future::Future;
    use std::os::unix::fs::{symlink, PermissionsExt};
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::time::Instant;
    use wiremock::{Mock, MockServer, ResponseTemplate};

    const VERSION: &str = "2.330.0";
    const IMAGE: &str = "octo/ci:1";

    /// What an image has in its `PATH`. The check runs in it with the `sh` of this machine.
    struct FakeImage {
        folder: tempfile::TempDir,
    }

    /// What the script needs besides the programs that the tests are about.
    const BASIC_TOOLS: [&str; 10] = [
        "cat", "chmod", "cp", "grep", "gzip", "mkdir", "mktemp", "mv", "rm", "uname",
    ];
    const RUNNER_THAT_STARTS: &str = "echo 2.330.0";

    impl FakeImage {
        /// One in which a job can start.
        fn new() -> Self {
            let folder = tempfile::tempdir().unwrap();
            let image = Self { folder };
            for folder in ["bin", "tmp", "release"] {
                std::fs::create_dir(image.path(folder)).unwrap();
            }
            for tool in BASIC_TOOLS {
                image.link(tool);
            }
            image.link("tar");
            image.has_program("id", "echo 0");
            image.downloads_runner(RUNNER_THAT_STARTS);
            image
        }

        fn path(&self, name: &str) -> PathBuf {
            self.folder.path().join(name)
        }

        fn link(&self, tool: &str) {
            let folders = std::env::var_os("PATH").unwrap();
            let mut tools = std::env::split_paths(&folders).map(|folder| folder.join(tool));
            let tool_here = tools.find(|path| path.exists());
            let tool_here = tool_here.unwrap_or_else(|| panic!("there is no {tool}"));
            symlink(tool_here, self.path("bin").join(tool)).unwrap();
        }

        fn has_program(&self, name: &str, script: &str) {
            write_program(&self.path("bin").join(name), script);
        }

        fn without(self, tool: &str) -> Self {
            std::fs::remove_file(self.path("bin").join(tool)).unwrap();
            self
        }

        /// GitHub answers with a release whose `run.sh` does this.
        fn downloads_runner(&self, run: &str) {
            write_program(&self.path("release/run.sh"), run);
            let archive = self.path("runner.tar.gz");
            let packed = Command::new("tar")
                .arg("-czf")
                .arg(&archive)
                .arg("-C")
                .arg(self.path("release"))
                .arg(".")
                .status();
            assert!(packed.unwrap().success());
            self.curl_downloads_with(&format!("cat '{}'", archive.display()));
        }

        /// `curl` reaches GitHub, and does this to download the release.
        fn curl_downloads_with(&self, download: &str) {
            let script =
                format!("case \"$*\" in *releases/download*) {download} ;; *) exit 0 ;; esac");
            self.has_program("curl", &script);
        }

        fn check(&self) -> Result<Addition, AddError> {
            let script = check_script(VERSION).unwrap();
            // The container's folders, which this machine must not get.
            let tmp = self.path("tmp/backyard-ci-runner");
            let script = script
                .replace("/tmp/backyard-ci-runner", tmp.to_str().unwrap())
                .replace(RUNNER_CACHE_PATH, self.path("runners").to_str().unwrap());
            let status = Command::new("/bin/sh")
                .args(["-c", &script])
                .env_clear()
                .env("PATH", self.path("bin"))
                .status();
            verdict(status.unwrap().code().unwrap().into(), IMAGE)
        }

        fn problem(&self) -> Problem {
            match self.check() {
                Ok(Addition::Unfit { problem }) => problem,
                other => panic!("{other:?}"),
            }
        }
    }

    fn write_program(path: &Path, script: &str) {
        std::fs::write(path, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn added() -> Addition {
        Addition::Added {
            reference: IMAGE.into(),
        }
    }

    #[test]
    fn a_job_can_start_in_an_image_with_curl_and_tar() {
        assert_eq!(FakeImage::new().check().unwrap(), added());
    }

    #[test]
    fn says_which_program_is_missing() {
        assert_eq!(FakeImage::new().without("curl").problem(), Problem::NoCurl);
        assert_eq!(FakeImage::new().without("tar").problem(), Problem::NoTar);
        let neither = FakeImage::new().without("curl").without("tar");
        assert_eq!(neither.problem(), Problem::NoCurlAndNoTar);
    }

    #[test]
    fn only_the_tar_of_gnu_needs_gzip() {
        let tar = |version: &str| {
            let image = FakeImage::new().without("tar").without("gzip");
            image.has_program("tar", &format!("echo '{version}'"));
            image
        };

        assert_eq!(tar("tar (GNU tar) 1.35").problem(), Problem::NoGzip);
        // This one unpacks nothing, but the check gets past the question.
        assert!(matches!(
            tar("tar (busybox) 1.36.1").check(),
            Err(AddError::RunnerNotDownloaded)
        ));
    }

    #[test]
    fn refuses_an_image_that_runs_as_another_user_than_root() {
        let image = FakeImage::new();
        image.has_program("id", "echo 1000");

        assert_eq!(image.problem(), Problem::NotRoot);
    }

    #[test]
    fn an_image_without_id_can_still_be_root() {
        assert_eq!(FakeImage::new().without("id").check().unwrap(), added());
    }

    #[test]
    fn tells_missing_certificates_from_a_missing_network() {
        let curl_ends_with = |code: i32| {
            let image = FakeImage::new();
            image.has_program("curl", &format!("exit {code}"));
            image
        };

        for code in [60, 77] {
            assert_eq!(curl_ends_with(code).problem(), Problem::NoCertificates);
        }
        for code in [6, 7, 28] {
            let checked = curl_ends_with(code).check();
            assert!(matches!(checked, Err(AddError::GithubUnreachable)));
        }
    }

    #[test]
    fn does_not_blame_the_image_for_a_broken_download() {
        let half = |image: &FakeImage| {
            let archive = image.path("runner.tar.gz");
            let bytes = std::fs::read(&archive).unwrap();
            std::fs::write(&archive, &bytes[..bytes.len() / 2]).unwrap();
        };
        let stops_halfway = FakeImage::new();
        half(&stops_halfway);
        let never_begins = FakeImage::new();
        never_begins.curl_downloads_with("exit 22");

        for image in [stops_halfway, never_begins] {
            let checked = image.check();
            assert!(
                matches!(checked, Err(AddError::RunnerNotDownloaded)),
                "{checked:?}"
            );
        }
    }

    #[test]
    fn the_runner_has_to_say_its_version() {
        for run in [
            "exit 1",
            // A crash of the runner, after which `run.sh` ends without an error.
            "echo 'cannot execute' >&2",
            // The folder of the download has the version in its name.
            "echo \"$0: not found\"; pwd",
        ] {
            let image = FakeImage::new();
            image.downloads_runner(run);
            assert_eq!(image.problem(), Problem::RunnerDoesNotStart, "{run}");
        }
    }

    #[test]
    fn the_runner_gets_the_settings_that_it_needs_as_root_and_without_libicu() {
        let image = FakeImage::new();
        image.downloads_runner(
            "[ \"$RUNNER_ALLOW_RUNASROOT$DOTNET_SYSTEM_GLOBALIZATION_INVARIANT\" = 11 ] && echo 2.330.0",
        );

        assert_eq!(image.check().unwrap(), added());
    }

    #[test]
    fn an_image_without_a_shell_is_no_puzzle() {
        for code in exit::NO_SHELL {
            assert_eq!(
                verdict(code, IMAGE).unwrap(),
                Addition::Unfit {
                    problem: Problem::NoShell
                }
            );
        }
        // For example killed because the engine has too little memory.
        assert!(matches!(
            verdict(137, IMAGE),
            Err(AddError::UnexpectedEnd(137))
        ));
    }

    #[test]
    fn the_container_gets_nothing_from_this_machine() {
        let spec = check_spec(IMAGE, VERSION).unwrap();

        assert_eq!(spec.runner_cache, CacheAccess::Unmounted);
        assert!(spec.caches.is_empty());
        assert!(spec.env.is_empty());
        assert!(check_spec(IMAGE, "2.330.0; rm").is_err());
    }

    #[test]
    fn serializes_for_the_window() {
        let json = |addition| serde_json::to_value(addition).unwrap();

        assert_eq!(
            json(added()),
            serde_json::json!({ "name": "added", "reference": IMAGE })
        );
        assert_eq!(
            json(Addition::Unfit {
                problem: Problem::NoCurlAndNoTar
            }),
            serde_json::json!({ "name": "unfit", "problem": "noCurlAndNoTar" })
        );
        let reason = "no login".into();
        assert_eq!(
            json(Addition::Refused { reason }),
            serde_json::json!({ "name": "refused", "reason": "no login" })
        );
    }

    /// How something on the fake engine ends.
    #[derive(Clone, Copy)]
    enum Ends<T> {
        With(T),
        Never,
    }

    impl<T> Ends<T> {
        async fn wait(self) -> T {
            match self {
                Self::With(result) => result,
                Self::Never => std::future::pending().await,
            }
        }
    }

    /// An engine without images, on which every container gets the ID `c1`.
    #[derive(Clone)]
    struct FakeEngine {
        download: Ends<Result<(), &'static str>>,
        container: Ends<i64>,
        cannot_start: bool,
        calls: Arc<Mutex<Vec<String>>>,
        called: Arc<Notify>,
    }

    impl Default for FakeEngine {
        fn default() -> Self {
            Self {
                download: Ends::With(Ok(())),
                container: Ends::With(0),
                cannot_start: false,
                calls: Arc::default(),
                called: Arc::default(),
            }
        }
    }

    impl FakeEngine {
        fn record(&self, call: String) {
            self.calls.lock().unwrap().push(call);
            self.called.notify_one();
        }

        fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }

        async fn until(&self, call: &str) {
            while self.calls().last().is_none_or(|last| last != call) {
                self.called.notified().await;
            }
        }
    }

    impl ImageStore for FakeEngine {
        async fn id(&self, reference: &str) -> Result<Option<String>, ImageError> {
            let pulled = self.calls().contains(&format!("pull {reference}"));
            Ok(pulled.then(|| "sha256:a".into()))
        }

        async fn pull(
            &self,
            reference: &str,
            _: Option<&RegistryLogin>,
            _: &OnProgress<'_>,
        ) -> Result<(), ImageError> {
            self.record(format!("pull {reference}"));
            self.download.wait().await.map_err(ImageError::new)
        }

        async fn sizes(&self) -> Result<BTreeMap<String, u64>, ImageError> {
            Ok(BTreeMap::new())
        }

        async fn remove(&self, _: &str) -> Result<Removal, ImageError> {
            unreachable!("a check removes no image")
        }

        async fn containers_of(&self, _: &str) -> Result<Vec<ImageContainer>, ImageError> {
            unreachable!("only a removal asks for them")
        }
    }

    impl Containers for FakeEngine {
        async fn create(&self, spec: &ContainerSpec) -> Result<String, ContainerError> {
            self.record(format!("create {} of {}", spec.name, spec.image));
            Ok("c1".into())
        }

        async fn start(&self, id: &str) -> Result<(), ContainerError> {
            self.record(format!("start {id}"));
            if self.cannot_start {
                return Err(ContainerError("no space left on device".into()));
            }
            Ok(())
        }

        async fn wait(&self, id: &str) -> Result<i64, ContainerError> {
            self.record(format!("wait {id}"));
            Ok(self.container.wait().await)
        }

        async fn remove(&self, id: &str) -> Result<(), ContainerError> {
            self.record(format!("remove {id}"));
            Ok(())
        }
    }

    const WHOLE_CHECK: [&str; 5] = [
        "pull octo/ci:1",
        "create backyard-ci-image-check of octo/ci:1",
        "start c1",
        "wait c1",
        "remove c1",
    ];

    /// The app with its data folder, and GitHub, which knows the newest runner.
    struct App {
        engine: FakeEngine,
        checks: ImageChecks,
        pulls: ImagePulls,
        settings: SettingsFile,
        _folder: tempfile::TempDir,
        _github: MockServer,
    }

    impl App {
        async fn on(engine: FakeEngine) -> Self {
            let newest = format!("https://github.com/actions/runner/releases/tag/v{VERSION}");
            let redirect = ResponseTemplate::new(302).insert_header("location", newest);
            Self::with_github(engine, redirect).await
        }

        async fn with_github(engine: FakeEngine, answer: ResponseTemplate) -> Self {
            let github = MockServer::start().await;
            Mock::given(wiremock::matchers::any())
                .respond_with(answer)
                .mount(&github)
                .await;
            let folder = tempfile::tempdir().unwrap();
            let own = PulledImagesFile::new(folder.path().join("images.json"));
            Self {
                engine,
                checks: ImageChecks::new(RunnerVersions::new(github.uri().parse().unwrap())),
                pulls: ImagePulls::new(own, |_| {}),
                settings: SettingsFile::new(folder.path().join("settings.json")),
                _folder: folder,
                _github: github,
            }
        }

        fn images(&self) -> AppImages<'_, FakeEngine> {
            AppImages {
                store: self.engine.clone(),
                pulls: &self.pulls,
                engine: Ok(EngineId("orbstack".into())),
                processor: Processor::Arm,
                pulled_for: PulledFor::Check,
                access: ImageAccess::new(no_logins()),
            }
        }

        async fn add(&self, name: &str) -> Result<Addition, AddError> {
            let check = self.checks.begin()?;
            check
                .add(name, &self.settings, self.images(), &self.engine)
                .await
        }

        fn list(&self) -> Vec<String> {
            self.settings.load().unwrap().added_images
        }
    }

    #[tokio::test]
    async fn an_image_that_passes_joins_the_list() {
        let app = App::on(FakeEngine::default()).await;

        assert_eq!(app.add("docker.io/octo/ci:1").await.unwrap(), added());

        assert_eq!(app.engine.calls(), WHOLE_CHECK);
        assert_eq!(app.list(), [IMAGE]);
    }

    #[tokio::test]
    async fn an_image_of_the_list_is_not_checked_again() {
        let app = App::on(FakeEngine::default()).await;
        app.add(IMAGE).await.unwrap();

        for (spelling, reference) in [
            ("index.docker.io/octo/ci:1", IMAGE),
            ("docker.io/library/python:3", "python:3"),
        ] {
            let reference = reference.into();
            assert_eq!(
                app.add(spelling).await.unwrap(),
                Addition::AlreadyListed { reference }
            );
        }

        assert_eq!(app.engine.calls(), WHOLE_CHECK);
        assert_eq!(app.list(), [IMAGE]);
    }

    #[tokio::test]
    async fn an_image_that_is_refused_does_not_join_the_list() {
        let no_curl = FakeEngine {
            container: Ends::With(exit::NO_CURL),
            ..Default::default()
        };
        let app = App::on(no_curl).await;

        assert_eq!(
            app.add(IMAGE).await.unwrap(),
            Addition::Unfit {
                problem: Problem::NoCurl
            }
        );

        assert_eq!(app.engine.calls(), WHOLE_CHECK);
        assert!(app.list().is_empty());
    }

    #[tokio::test]
    async fn an_image_that_cannot_be_downloaded_is_not_run() {
        let cannot_download = |error| FakeEngine {
            download: Ends::With(Err(error)),
            ..Default::default()
        };

        let app = App::on(cannot_download("manifest unknown")).await;
        let reason =
            "octo/ci:1 doesn't exist, or needs a login to docker.io. Run `docker login docker.io`.";
        let refused = Addition::Refused {
            reason: reason.into(),
        };
        assert_eq!(app.add(IMAGE).await.unwrap(), refused);
        assert_eq!(app.engine.calls(), ["pull octo/ci:1"]);
        assert!(app.list().is_empty());

        let app = App::on(cannot_download("no matching manifest for linux/arm64")).await;
        assert_eq!(app.add(IMAGE).await.unwrap(), Addition::WrongProcessor);

        let app = App::on(cannot_download("no space left on device")).await;
        assert_eq!(
            app.add(IMAGE).await.unwrap_err().to_string(),
            "the download failed: no space left on device"
        );
        assert_eq!(app.engine.calls(), ["pull octo/ci:1"]);
        assert!(app.list().is_empty());
    }

    #[tokio::test]
    async fn downloads_nothing_for_a_check_that_cannot_work() {
        let app = App::with_github(FakeEngine::default(), ResponseTemplate::new(500)).await;
        let error = app.add(IMAGE).await.unwrap_err();
        assert!(matches!(error, AddError::RunnerVersion(_)), "{error}");

        let app = App::on(FakeEngine::default()).await;
        let error = app.add("octo ci").await.unwrap_err();
        assert_eq!(error.to_string(), "\"octo ci\" is not an image reference");

        let fill = |settings: &mut crate::settings::Settings| {
            (0..50).try_for_each(|number| settings.add_image(&format!("octo/ci:n{number}")))
        };
        app.settings.change(fill).unwrap();
        let error = app.add(IMAGE).await.unwrap_err();
        assert!(matches!(
            error,
            AddError::Settings(SettingsError::TooManyImages(_))
        ));

        assert!(app.engine.calls().is_empty());
    }

    #[tokio::test]
    async fn an_image_that_is_being_checked_is_marked() {
        let checking = FakeEngine {
            container: Ends::Never,
            ..Default::default()
        };
        let app = App::on(checking).await;
        let marked = || {
            let settings = app.settings.load().unwrap();
            app.pulls.marks.images(&settings).into_iter().collect()
        };
        let meanwhile = async {
            app.engine.until("wait c1").await;
            let marked: Vec<_> = marked();
            assert_eq!(marked, [IMAGE]);
            app.checks.cancel();
        };

        let (ended, ()) = tokio::join!(app.add(IMAGE), meanwhile);

        assert_eq!(ended.unwrap(), Addition::Cancelled);
        assert!(marked().is_empty());
    }

    #[tokio::test]
    async fn a_check_waits_until_the_removal_of_its_image_ends() {
        let app = App::on(FakeEngine::default()).await;
        let images = app.images();
        let names = BTreeSet::from([IMAGE.to_string()]);
        let engine = EngineId("orbstack".into());
        let removing = images.begin_removal(&engine, "sha256:a", &names).await;

        let mut check = Box::pin(app.add(IMAGE));
        let waits = tokio::time::timeout(Duration::from_millis(200), &mut check);
        assert!(waits.await.is_err());
        assert!(app.engine.calls().is_empty());

        drop(removing);
        assert_eq!(check.await.unwrap(), added());
    }

    #[tokio::test]
    async fn cancelling_ends_the_download_and_the_container() {
        let downloading = FakeEngine {
            download: Ends::Never,
            ..Default::default()
        };
        let checking = FakeEngine {
            container: Ends::Never,
            ..Default::default()
        };

        for (engine, last_call, calls) in [
            (downloading, "pull octo/ci:1", &WHOLE_CHECK[..1]),
            (checking, "wait c1", &WHOLE_CHECK[..]),
        ] {
            let app = App::on(engine).await;
            let cancel = async {
                app.engine.until(last_call).await;
                app.checks.cancel();
            };

            let (addition, ()) = tokio::join!(app.add(IMAGE), cancel);

            assert_eq!(addition.unwrap(), Addition::Cancelled);
            assert_eq!(app.engine.calls(), calls);
            assert!(app.pulls.view().running.is_empty());
            assert!(app.list().is_empty());
        }
    }

    #[tokio::test]
    async fn a_check_can_be_cancelled_before_the_engine_is_known() {
        let checking = FakeEngine {
            container: Ends::Never,
            ..Default::default()
        };
        let app = App::on(checking).await;

        let check = app.checks.begin().unwrap();
        app.checks.cancel();
        let addition = check.add(IMAGE, &app.settings, app.images(), &app.engine);
        let addition = addition.await;

        assert_eq!(addition.unwrap(), Addition::Cancelled);
        assert!(app.list().is_empty());
    }

    #[tokio::test]
    async fn only_one_image_is_checked_at_a_time() {
        let app = App::on(FakeEngine::default()).await;
        // Without a check, this must not end the next one.
        app.checks.cancel();

        let first = app.checks.begin().unwrap();
        assert!(matches!(app.add(IMAGE).await, Err(AddError::Busy)));
        drop(first);

        assert_eq!(app.add(IMAGE).await.unwrap(), added());
    }

    #[tokio::test]
    async fn a_container_that_cannot_start_is_removed() {
        let app = App::on(FakeEngine {
            cannot_start: true,
            ..Default::default()
        })
        .await;

        let error = app.add(IMAGE).await.unwrap_err();

        assert_eq!(
            error.to_string(),
            "the container for the check didn't run: no space left on device"
        );
        assert_eq!(app.engine.calls().last().unwrap(), "remove c1");
        assert!(app.list().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_check_does_not_take_for_ever() {
        let engine = FakeEngine {
            container: Ends::Never,
            ..Default::default()
        };
        let spec = check_spec(IMAGE, VERSION).unwrap();

        let error = run_check(&engine, spec, &Notify::new()).await.unwrap_err();

        assert_eq!(error.to_string(), "the check took longer than 15 minutes");
        assert_eq!(engine.calls().last().unwrap(), "remove c1");
    }

    /// Says how long it took, so that a slow run of the test explains itself.
    async fn timed<T>(what: &str, work: impl Future<Output = T>) -> T {
        let began = Instant::now();
        let result = work.await;
        println!("{what} took {:.1?}", began.elapsed());
        result
    }

    /// Needs a running engine that can reach GitHub and Docker Hub. It downloads the runner each time, as
    /// that is part of the check, so it takes minutes on a slow connection. `CLAUDE.md` says when to run it.
    #[tokio::test]
    #[ignore = "needs a running container engine"]
    async fn real_engine_checks_images() {
        use crate::executor::DockerContainers;
        use crate::images::DockerImages;
        use crate::runner_version::LATEST_RELEASE_URL;
        use bollard::query_parameters::InspectContainerOptions;
        const NO_CURL: &str = "busybox:1.36";
        const NO_SHELL: &str = "hello-world:latest";
        // Not the name that an installed app uses on this engine.
        const NAME: &str = "backyard-ci-test-image-check";

        let socket = crate::real_engine::socket().await;
        let docker = crate::engine::connect(&socket).unwrap();
        let images = DockerImages::new(docker.clone());
        let containers = DockerContainers::new(docker.clone());
        let versions = RunnerVersions::new(LATEST_RELEASE_URL.parse().unwrap());
        let version = versions.latest().await.unwrap();
        let spec = |reference| ContainerSpec {
            name: NAME.into(),
            ..check_spec(reference, &version).unwrap()
        };
        let inspect = || docker.inspect_container(NAME, None::<InspectContainerOptions>);
        for image in [DEFAULT_IMAGE, NO_CURL, NO_SHELL] {
            let ready = crate::real_engine::image(&images, image);
            timed(&format!("getting {image}"), ready).await;
        }

        // Nothing from this machine is in the container.
        let id = containers.create(&spec(NO_CURL)).await.unwrap();
        let container = inspect().await.unwrap();
        let host = container.host_config.unwrap();
        assert!(host.binds.unwrap_or_default().is_empty());
        assert!(host.mounts.unwrap_or_default().is_empty());
        assert!(container.mounts.unwrap_or_default().is_empty());
        let env = container.config.unwrap().env.unwrap_or_default();
        assert!(!env.iter().any(|variable| variable.contains("BACKYARD")));
        containers.remove(&id).await.unwrap();

        let check = |reference| {
            let (containers, spec) = (&containers, spec(reference));
            async move {
                let cancelled = Notify::new();
                let check = run_check(containers, spec, &cancelled);
                timed(&format!("checking {reference}"), check)
                    .await
                    .unwrap()
            }
        };
        assert_eq!(
            check(DEFAULT_IMAGE).await,
            Addition::Added {
                reference: DEFAULT_IMAGE.into()
            }
        );
        for (reference, problem) in [(NO_CURL, Problem::NoCurl), (NO_SHELL, Problem::NoShell)] {
            assert_eq!(check(reference).await, Addition::Unfit { problem });
        }
        assert!(inspect().await.is_err(), "the container is still there");
    }
}
