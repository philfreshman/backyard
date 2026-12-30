//! Finds the login for a registry that Docker or Podman keeps on this machine, for downloading a
//! private image. The app has none of its own, asks for none, and never stores or logs one: it is
//! read again for each download (docs/security.md).

#[cfg(test)]
pub(crate) mod fakes;
mod files;
mod helper;
#[cfg(all(test, unix))]
mod tests;

use crate::engine::{self, Os, Platform};
use crate::engine_start::TOOL_FOLDERS;
use crate::images::{registry, DOCKER_HUB};
use crate::process::Limits;
use crate::redact;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use bollard::auth::DockerCredentials;
use bollard::Docker;
use files::{Kept, LoginFile};
use std::ffi::OsString;
use std::path::PathBuf;
use std::time::Duration;

/// A helper can wait for the user, for example until they have unlocked the keychain.
const HELPER_LIMITS: Limits = Limits {
    time: Duration::from_secs(60),
    output: 64 * 1024,
};

/// Where the makers of helpers put them, apart from [`TOOL_FOLDERS`].
const HELPER_FOLDERS_IN_HOME: [&str; 3] = [".docker/bin", ".orbstack/bin", "google-cloud-sdk/bin"];
const HELPER_FOLDER_OF_DOCKER_DESKTOP: &str = "/Applications/Docker.app/Contents/Resources/bin";

/// How Docker calls its Hub where a login is kept or sent.
const DOCKER_HUB_ADDRESS: &str = "https://index.docker.io/v1/";

/// Whose logins count.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoginTool {
    Docker,
    Podman,
}

impl LoginTool {
    /// What the user has to run to log in.
    pub fn command(self, registry: &str) -> String {
        let program = match self {
            Self::Docker => "docker",
            Self::Podman => "podman",
        };
        format!("{program} login {registry}")
    }
}

/// A login for one registry. It can't be printed, so that it is in no log by mistake.
pub struct RegistryLogin {
    registry: String,
    secret: Secret,
}

enum Secret {
    Password { user: String, password: String },
    IdentityToken(String),
}

impl Secret {
    fn password(user: String, password: String) -> Self {
        redact::remember(&password);
        // How registries get it.
        redact::remember(&STANDARD.encode(format!("{user}:{password}")));
        Self::Password { user, password }
    }

    fn identity_token(token: String) -> Self {
        redact::remember(&token);
        Self::IdentityToken(token)
    }
}

impl RegistryLogin {
    /// For the engine. It sends the login only to the registry that is named here.
    pub fn credentials(&self) -> DockerCredentials {
        let address = match self.registry.as_str() {
            DOCKER_HUB => DOCKER_HUB_ADDRESS,
            registry => registry,
        };
        let credentials = DockerCredentials {
            serveraddress: Some(address.into()),
            ..Default::default()
        };
        match &self.secret {
            Secret::Password { user, password } => DockerCredentials {
                username: Some(user.clone()),
                password: Some(password.clone()),
                ..credentials
            },
            Secret::IdentityToken(token) => DockerCredentials {
                identitytoken: Some(token.clone()),
                ..credentials
            },
        }
    }
}

/// Why nobody knows whether there is a login. What the file or the helper says is never in here,
/// because it can have the login itself.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum LoginProblem {
    #[error("{0} can't be read")]
    File(PathBuf),
    #[error("{0} names a helper that can't be one")]
    HelperName(PathBuf),
    #[error("{0} was not found")]
    HelperMissing(String),
    #[error("{0} failed")]
    HelperFailed(String),
    #[error("{program} took longer than {seconds} s")]
    HelperTooSlow { program: String, seconds: u64 },
    #[error("{0} gave an answer that Backyard can't read")]
    HelperAnswer(String),
}

/// Where this machine keeps things.
#[derive(Debug, Clone)]
pub struct Places {
    pub platform: Platform,
    /// `$DOCKER_CONFIG`, the folder that takes the place of `~/.docker`.
    pub docker_config: Option<PathBuf>,
    /// `$PATH`.
    pub path: OsString,
}

impl Places {
    pub fn current() -> Self {
        let docker_config = std::env::var_os("DOCKER_CONFIG").filter(|folder| !folder.is_empty());
        Self {
            platform: Platform::current(),
            docker_config: docker_config.map(PathBuf::from),
            path: std::env::var_os("PATH").unwrap_or_default(),
        }
    }

    fn docker_file(&self) -> LoginFile {
        let folder = self.docker_config.clone();
        let folder = folder.unwrap_or_else(|| self.platform.home.join(".docker"));
        LoginFile::of_docker(folder.join("config.json"))
    }

    fn podman_files(&self) -> Vec<LoginFile> {
        let of_session = match self.platform.os {
            Os::Linux => self.platform.runtime_dir.clone(),
            Os::MacOs | Os::Windows => None,
        };
        let folders = of_session
            .into_iter()
            .chain([self.platform.home.join(".config")]);
        folders
            .map(|folder| LoginFile::of_podman(folder.join("containers/auth.json")))
            .collect()
    }

    /// An app started from the desktop doesn't get the user's PATH.
    fn helper_folders(&self) -> Vec<PathBuf> {
        let in_home = HELPER_FOLDERS_IN_HOME.map(|folder| self.platform.home.join(folder));
        std::env::split_paths(&self.path)
            .chain(TOOL_FOLDERS.iter().map(PathBuf::from))
            .chain(in_home)
            .chain([PathBuf::from(HELPER_FOLDER_OF_DOCKER_DESKTOP)])
            // A relative folder would depend on where the app was started.
            .filter(|folder| folder.is_absolute())
            .collect()
    }
}

/// The logins that count for one engine.
#[derive(Debug, Clone)]
pub struct RegistryLogins {
    tool: LoginTool,
    files: Vec<LoginFile>,
    helper_folders: Vec<PathBuf>,
    helper_limits: Limits,
}

impl RegistryLogins {
    pub fn new(tool: LoginTool, places: &Places) -> Self {
        let mut files = match tool {
            LoginTool::Docker => Vec::new(),
            LoginTool::Podman => places.podman_files(),
        };
        // Podman takes the logins of Docker too.
        files.push(places.docker_file());
        Self {
            tool,
            files,
            helper_folders: places.helper_folders(),
            helper_limits: HELPER_LIMITS,
        }
    }

    pub async fn of_engine(docker: &Docker, places: &Places) -> Self {
        let tool = match engine::is_podman(docker).await {
            true => LoginTool::Podman,
            false => LoginTool::Docker,
        };
        Self::new(tool, places)
    }

    pub fn tool(&self) -> LoginTool {
        self.tool
    }

    /// The login for the registry of `reference`, if there is one. Can take as long as the user needs to
    /// unlock the keychain. A helper that is still running ends when nobody waits for this any more.
    pub async fn find(&self, reference: &str) -> Result<Option<RegistryLogin>, LoginProblem> {
        let mut problem = None;
        for file in &self.files {
            match self.find_in(file, reference).await {
                Ok(Some(secret)) => {
                    let registry = registry(reference).to_string();
                    return Ok(Some(RegistryLogin { registry, secret }));
                }
                Ok(None) => {}
                Err(error) => problem = problem.or(Some(error)),
            }
        }
        problem.map_or(Ok(None), Err)
    }

    async fn find_in(
        &self,
        file: &LoginFile,
        reference: &str,
    ) -> Result<Option<Secret>, LoginProblem> {
        match file.look_up(reference)? {
            Kept::Nowhere => Ok(None),
            Kept::InFile(secret) => Ok(Some(secret)),
            Kept::WithHelper { name, key } => {
                helper::ask(&name, &key, &self.helper_folders, &self.helper_limits).await
            }
        }
    }
}
