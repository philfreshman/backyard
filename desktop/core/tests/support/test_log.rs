//! The app's log in a folder of its own. It is one for the whole process, so all tests of a file share it.

use backyard_core::app_log;
use std::path::Path;
use std::sync::OnceLock;
use tempfile::TempDir;

pub fn start_log() {
    static FOLDER: OnceLock<TempDir> = OnceLock::new();
    FOLDER.get_or_init(|| {
        let folder = tempfile::tempdir().unwrap();
        app_log::start(folder.path(), Path::new("/Users/mira"));
        folder
    });
}
