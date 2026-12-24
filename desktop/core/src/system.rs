//! Which system the app runs on, for its log and for problem reports.

use std::path::Path;

const MAC_VERSION_FILE: &str = "/System/Library/CoreServices/SystemVersion.plist";
const LINUX_VERSION_FILE: &str = "/etc/os-release";

/// Such as `macOS 27.3 (aarch64)`. Without the version where no file tells it.
pub fn name() -> String {
    let system = match std::env::consts::OS {
        "macos" => mac_name(&read(MAC_VERSION_FILE)),
        "linux" => linux_name(&read(LINUX_VERSION_FILE)),
        "windows" => "Windows".into(),
        other => other.into(),
    };
    format!("{system} ({})", std::env::consts::ARCH)
}

fn read(path: &str) -> String {
    std::fs::read_to_string(Path::new(path)).unwrap_or_default()
}

fn mac_name(version_file: &str) -> String {
    let version = version_file
        .split_once("<key>ProductVersion</key>")
        .and_then(|(_, rest)| rest.split_once("<string>"))
        .and_then(|(_, rest)| rest.split_once("</string>"));
    match version {
        Some((version, _)) => format!("macOS {version}"),
        None => "macOS".into(),
    }
}

fn linux_name(version_file: &str) -> String {
    version_file
        .lines()
        .find_map(|line| line.strip_prefix("PRETTY_NAME="))
        .map_or("Linux".into(), |name| name.trim_matches('"').into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_the_version_of_macos() {
        let file = "<dict>\n\t<key>ProductName</key>\n\t<string>macOS</string>\n\t<key>ProductVersion</key>\n\t<string>27.3</string>\n</dict>";

        assert_eq!(mac_name(file), "macOS 27.3");
        assert_eq!(mac_name(""), "macOS");
    }

    #[test]
    fn names_the_linux_distribution() {
        let file = "NAME=\"Ubuntu\"\nPRETTY_NAME=\"Ubuntu 24.04.3 LTS\"\n";

        assert_eq!(linux_name(file), "Ubuntu 24.04.3 LTS");
        assert_eq!(linux_name(""), "Linux");
    }
}
