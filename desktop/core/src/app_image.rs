//! An AppImage is one file that holds the app and the libraries it needs (Linux).

use std::ffi::{OsStr, OsString};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::Command;

/// What an AppImage sets for itself besides folders. The theme is one that the app comes with, not
/// the user's.
const OWN_VARIABLES: [&str; 6] = [
    "APPDIR",
    "APPIMAGE",
    "ARGV0",
    "OWD",
    "GTK_THEME",
    "PYTHONDONTWRITEBYTECODE",
];

/// The AppImage this program was started from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppImage {
    /// The file the user downloaded.
    pub file: PathBuf,
    /// Where its content is while it runs.
    folder: PathBuf,
}

impl AppImage {
    pub fn running() -> Option<Self> {
        let folder = |name| std::env::var_os(name).map(PathBuf::from);
        Self::of(
            &std::env::current_exe().ok()?,
            folder("APPIMAGE")?,
            folder("APPDIR")?,
        )
    }

    /// `file` and `folder` can come from another AppImage, for example a terminal that this
    /// program was started from. Replacing that one with an update would be very wrong.
    fn of(executable: &Path, file: PathBuf, folder: PathBuf) -> Option<Self> {
        (executable.starts_with(&folder) && file.is_file()).then_some(Self { file, folder })
    }

    /// Lets `command` run like it was started outside the AppImage. With the app's libraries,
    /// which can be older than the system's, other programs may not start at all.
    pub fn restore_environment(&self, command: &mut Command) {
        for (name, value) in environment_changes(&self.folder, std::env::vars_os()) {
            match value {
                Some(value) => command.env(name, value),
                None => command.env_remove(name),
            };
        }
    }
}

/// How every Linux program starts.
const PROGRAM_START: &[u8] = b"\x7fELF";

/// Puts `new` in the place of `file` in one step: after a crash or a full disk, the old version is
/// still there. A running app keeps the file it was started from.
pub fn replace(file: &Path, new: &[u8]) -> io::Result<()> {
    if !new.starts_with(PROGRAM_START) {
        let problem = "the download is not a program";
        return Err(io::Error::new(io::ErrorKind::InvalidData, problem));
    }
    let mut name = OsString::from(".");
    name.push(file.file_name().unwrap_or_default());
    name.push(".new");
    let beside = file.with_file_name(name);
    let written = write_like(file, &beside, new).and_then(|()| std::fs::rename(&beside, file));
    if written.is_err() {
        let _ = std::fs::remove_file(&beside);
    }
    written
}

/// Writes `content` to `path`, with the permissions of `model`.
fn write_like(model: &Path, path: &Path, content: &[u8]) -> io::Result<()> {
    let permissions = std::fs::metadata(model)?.permissions();
    let mut file = std::fs::File::create(path)?;
    file.write_all(content)?;
    file.set_permissions(permissions)?;
    // Without this, a power cut could leave the new name with nothing in it.
    file.sync_all()
}

fn environment_changes(
    app_folder: &Path,
    variables: impl IntoIterator<Item = (OsString, OsString)>,
) -> Vec<(OsString, Option<OsString>)> {
    variables
        .into_iter()
        .filter_map(|(name, value)| {
            if OWN_VARIABLES.iter().any(|own| name == *own) {
                return Some((name, None));
            }
            let rest = without_folder(app_folder, &value)?;
            Some((name, rest))
        })
        .collect()
}

/// The list of folders in `value` without those of the app, or `None` if it has none of them.
fn without_folder(app_folder: &Path, value: &OsStr) -> Option<Option<OsString>> {
    let is_own = |path: &PathBuf| path.starts_with(app_folder);
    if !std::env::split_paths(value).any(|path| is_own(&path)) {
        return None;
    }
    let others: Vec<_> = std::env::split_paths(value)
        .filter(|path| !is_own(path) && !path.as_os_str().is_empty())
        .collect();
    if others.is_empty() {
        return Some(None);
    }
    Some(std::env::join_paths(others).ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    const APP_DIR: &str = "/tmp/.mount_BackyaXyz";
    const NEW: &[u8] = b"\x7fELF the new version";

    #[test]
    fn belongs_only_to_the_app_image_it_runs_from() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("Backyard.AppImage");
        std::fs::write(&file, "").unwrap();
        let of = |executable: &str, file: &Path| {
            AppImage::of(Path::new(executable), file.into(), APP_DIR.into())
        };
        let inside = format!("{APP_DIR}/usr/bin/backyard-ci");

        assert_eq!(of(&inside, &file).unwrap().file, file);
        assert_eq!(of("/usr/bin/backyard-ci", &file), None);
        assert_eq!(of(&inside, &dir.path().join("gone")), None);
    }

    #[test]
    fn is_replaced_as_a_whole_and_stays_executable() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("My Backyard.AppImage");
        std::fs::write(&file, "old").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o750)).unwrap();
        let running = std::fs::File::open(&file).unwrap();

        replace(&file, NEW).unwrap();

        assert_eq!(std::fs::read(&file).unwrap(), NEW);
        assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o750);
        assert_eq!(std::io::read_to_string(running).unwrap(), "old");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn stays_as_it_is_if_the_update_is_no_program() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("Backyard.AppImage");
        std::fs::write(&file, "old").unwrap();

        assert!(replace(&file, b"<html>Not found</html>").is_err());

        assert_eq!(std::fs::read(&file).unwrap(), b"old");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    fn changes(variables: &[(&str, &str)]) -> Vec<(String, Option<String>)> {
        let variables = variables
            .iter()
            .map(|(name, value)| (OsString::from(name), OsString::from(value)));
        let text = |value: OsString| value.into_string().unwrap();
        environment_changes(Path::new(APP_DIR), variables)
            .into_iter()
            .map(|(name, value)| (text(name), value.map(text)))
            .collect()
    }

    #[test]
    fn other_programs_get_their_own_libraries_back() {
        assert_eq!(
            changes(&[
                ("LD_LIBRARY_PATH", "/tmp/.mount_BackyaXyz/usr/lib:/opt/lib"),
                ("GTK_PATH", "/tmp/.mount_BackyaXyz/usr/lib/gtk-3.0"),
                (
                    "XDG_DATA_DIRS",
                    "/tmp/.mount_BackyaXyz/usr/share:/usr/share::"
                ),
                ("HOME", "/home/me"),
                ("PATH", "/usr/bin:/tmp/.mount_BackyaXyzOther/bin"),
            ]),
            [
                ("LD_LIBRARY_PATH".to_string(), Some("/opt/lib".to_string())),
                ("GTK_PATH".into(), None),
                ("XDG_DATA_DIRS".into(), Some("/usr/share".into())),
            ]
        );
    }

    #[test]
    fn other_programs_do_not_take_themselves_for_the_app_image() {
        assert_eq!(
            changes(&[
                ("APPDIR", APP_DIR),
                ("APPIMAGE", "/home/me/Backyard.AppImage"),
                ("GTK_THEME", "Adwaita:light"),
                ("PYTHONDONTWRITEBYTECODE", "1"),
                ("DOCKER_HOST", "unix:///run/user/1000/docker.sock"),
                ("HTTPS_PROXY", "http://proxy:3128"),
                ("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/1000/bus"),
            ]),
            ["APPDIR", "APPIMAGE", "GTK_THEME", "PYTHONDONTWRITEBYTECODE"]
                .map(|name| (name.to_string(), None))
        );
    }
}
