//! Machines for tests, so that none of them reads a login of whoever runs it.

use super::{LoginTool, Places, RegistryLogins};
use crate::engine::{Os, Platform};
use std::ffi::OsString;

/// For tests that are not about logins.
pub fn no_logins() -> RegistryLogins {
    let platform = Platform {
        os: Os::MacOs,
        home: "/nowhere".into(),
        runtime_dir: None,
    };
    let places = Places {
        platform,
        docker_config: None,
        path: OsString::new(),
    };
    RegistryLogins::new(LoginTool::Docker, &places)
}

#[cfg(unix)]
pub use machine::*;

#[cfg(unix)]
mod machine {
    use super::*;
    use bollard::{Docker, API_DEFAULT_VERSION};
    use serde_json::json;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;
    use tempfile::TempDir;
    use wiremock::MockServer;

    /// No helper that somebody has installed is called this.
    pub const HELPER: &str = "made-up-for-backyard";

    /// Talks to a server that plays an engine.
    pub fn connect(engine: &MockServer) -> Docker {
        const SECONDS: u64 = 10;
        Docker::connect_with_http(&engine.uri(), SECONDS, API_DEFAULT_VERSION).unwrap()
    }

    /// Has a home folder of its own. The helper in it is a script.
    pub struct Machine {
        home: TempDir,
        pub os: Os,
        tool: LoginTool,
    }

    impl Machine {
        pub fn with(tool: LoginTool) -> Self {
            let home = tempfile::tempdir().unwrap();
            let os = Os::MacOs;
            Self { home, os, tool }
        }

        pub fn path(&self, name: &str) -> PathBuf {
            self.home.path().join(name)
        }

        pub fn has(self, file: &str, contents: impl ToString) -> Self {
            let path = self.path(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, contents.to_string()).unwrap();
            self
        }

        pub fn has_docker_file(self, contents: impl ToString) -> Self {
            self.has(".docker/config.json", contents)
        }

        /// In the script, `$folder` is one where it can leave files.
        pub fn has_helper(self, script: &str) -> Self {
            let file = format!(".docker/bin/docker-credential-{HELPER}");
            let start = format!("#!/bin/sh\nfolder='{}'\n", self.home.path().display());
            let machine = self.has(&file, start + script);
            let runs = std::fs::Permissions::from_mode(0o755);
            std::fs::set_permissions(machine.path(&file), runs).unwrap();
            machine
        }

        /// The helper has all logins, and does this when it is asked.
        pub fn with_helper(script: &str) -> Self {
            Self::with(LoginTool::Docker)
                .has_docker_file(json!({ "auths": { "ghcr.io": {} }, "credsStore": HELPER }))
                .has_helper(script)
        }

        pub fn places(&self) -> Places {
            Places {
                platform: Platform {
                    os: self.os,
                    home: self.home.path().into(),
                    runtime_dir: Some(self.path("runtime")),
                },
                docker_config: None,
                path: OsString::new(),
            }
        }

        pub fn logins(&self) -> RegistryLogins {
            RegistryLogins::new(self.tool, &self.places())
        }
    }
}
