//! The file by which a Linux desktop finds the app for `backyard-ci://` links.

use std::io;
use std::path::Path;

const PROGRAM_LINE: &str = "Exec=";
/// Characters that a program's path may only have in quotes, by the desktop entry specification.
/// `%` starts a placeholder.
const NEEDS_QUOTES: &str = "\"'\\><~|&;$*?#()`%";

/// Takes the quotes away that Tauri puts around the program in `file`, if its path works without
/// them. `xdg-open` can't read them when there is no desktop such as GNOME or KDE, only a window
/// manager. Chrome then doesn't open the app at the end of linking.
pub fn remove_needless_quotes(file: &Path) -> io::Result<()> {
    match without_needless_quotes(&std::fs::read_to_string(file)?) {
        Some(entry) => std::fs::write(file, entry),
        None => Ok(()),
    }
}

/// `None` if there is nothing to change.
fn without_needless_quotes(entry: &str) -> Option<String> {
    let (before, line) = entry.split_once(&format!("{PROGRAM_LINE}\""))?;
    let (program, after) = line.split_once('"')?;
    let needs_quotes = |c: char| c.is_whitespace() || NEEDS_QUOTES.contains(c);
    (!program.contains(needs_quotes)).then(|| format!("{before}{PROGRAM_LINE}{program}{after}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What Tauri writes.
    fn entry(program: &str) -> String {
        format!(
            "[Desktop Entry]\nType=Application\nName=Backyard\nExec={program} %u\nTerminal=false\n"
        )
    }

    #[test]
    fn leaves_a_plain_path_without_quotes() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("backyard-ci-handler.desktop");
        let app = "/home/josé/Apps/Backyard-linux-x64.AppImage";
        std::fs::write(&file, entry(&format!("\"{app}\""))).unwrap();

        remove_needless_quotes(&file).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), entry(app));

        remove_needless_quotes(&file).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), entry(app));
    }

    #[test]
    fn keeps_quotes_that_the_path_needs() {
        for path in [
            "/home/me/My Apps/Backyard.AppImage",
            "/home/me/Backyard(1).AppImage",
            "/home/me/100%/Backyard.AppImage",
            "/home/me/$HOME/Backyard.AppImage",
        ] {
            let quoted = entry(&format!("\"{path}\""));
            assert_eq!(without_needless_quotes(&quoted), None, "{path}");
        }
    }
}
