//! An app with a stand-in for the worker, for the tests of whatever asks the worker about links.

use crate::device_key::DeviceKey;
use crate::install::InstallFlow;
use crate::linking::Linker;
use crate::links::{LinkedInstallation, LinksFile};
use crate::worker_client::WorkerClient;
use std::sync::Arc;
use url::Url;
use wiremock::MockServer;

pub struct Fixture {
    pub server: MockServer,
    pub linker: Linker,
    dir: tempfile::TempDir,
}

impl Fixture {
    pub async fn linked_to(links: impl IntoIterator<Item = LinkedInstallation>) -> Self {
        let server = MockServer::start().await;
        let dir = tempfile::tempdir().unwrap();
        for link in links {
            links_file_in(&dir).upsert(link).unwrap();
        }
        let linker = Linker::new(
            Arc::new(DeviceKey::from_secret([7; 32])),
            WorkerClient::new(Url::parse(&server.uri()).unwrap()),
            InstallFlow::new("backyard-ci"),
            links_file_in(&dir),
        );
        Self {
            server,
            linker,
            dir,
        }
    }

    pub fn links_file(&self) -> LinksFile {
        links_file_in(&self.dir)
    }
}

fn links_file_in(dir: &tempfile::TempDir) -> LinksFile {
    LinksFile::new(dir.path().join("links.json"))
}
