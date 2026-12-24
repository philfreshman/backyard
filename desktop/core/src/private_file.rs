//! Files with what the jobs of the user print. Nobody else on the machine may read them. On Windows, the
//! folders of the user already see to that.

use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::path::Path;

#[cfg(unix)]
const ONLY_THE_USER: u32 = 0o600;

/// Creates an empty file, also in place of an old one, which would keep its permissions.
pub fn create(path: &Path) -> io::Result<File> {
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    open(OpenOptions::new().write(true).create_new(true), path)
}

/// Saves `text` where the user wants it. A file that is already there keeps its permissions, because
/// they are the user's choice.
pub fn save_text(path: &Path, text: &str) -> io::Result<()> {
    let mut file = open(
        OpenOptions::new().write(true).create(true).truncate(true),
        path,
    )?;
    file.write_all(text.as_bytes())
}

#[cfg(unix)]
fn open(options: &mut OpenOptions, path: &Path) -> io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    options.mode(ONLY_THE_USER).open(path)
}

#[cfg(not(unix))]
fn open(options: &mut OpenOptions, path: &Path) -> io::Result<File> {
    options.open(path)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn mode(path: &Path) -> u32 {
        std::fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn a_text_that_the_user_saves_is_only_for_them() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("log.txt");

        save_text(&path, "a longer text").unwrap();
        save_text(&path, "text").unwrap();

        assert_eq!(std::fs::read_to_string(&path).unwrap(), "text");
        assert_eq!(mode(&path), 0o600);
    }

    #[test]
    fn a_new_file_does_not_take_over_who_could_read_the_old_one() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("7.tmp");
        std::fs::write(&path, "left by a crash").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();

        create(&path).unwrap();

        assert_eq!(std::fs::read(&path).unwrap(), b"");
        assert_eq!(mode(&path), 0o600);
    }
}
