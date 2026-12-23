//! Where Claude Code is installed, and how it is started: without tools, settings or memory.

use super::process::{self, Ended, Limits, RunError, Stop};
use crate::engine::{Os, Platform};
use crate::engine_start::{search_path, TOOL_FOLDERS};
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use tokio::process::Command;

/// The answer's form. Claude Code checks it and lets Claude correct it.
pub(super) const ANSWER_SCHEMA: &str = r#"{"type":"object","additionalProperties":false,"required":["file","changes","unchanged","unsure"],"properties":{"file":{"type":"string"},"changes":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["job","what","why"],"properties":{"job":{"type":"string"},"what":{"type":"string"},"why":{"type":"string"}}}},"unchanged":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["job","why"],"properties":{"job":{"type":"string"},"why":{"type":"string"}}}},"unsure":{"type":"array","items":{"type":"string"}}}}"#;

/// Each turns off something that could act on its own or add to the question.
const OPTIONS: [&str; 15] = [
    "--print",
    "--output-format",
    "json",
    // No built-in tools, and none from elsewhere.
    "--tools",
    "",
    "--disallowedTools",
    "mcp__*",
    "--strict-mcp-config",
    "--no-chrome",
    // No settings, hooks, plugins, skills or CLAUDE.md of the user or a project.
    "--setting-sources",
    "",
    "--safe-mode",
    "--disable-slash-commands",
    // Nothing to find in the user's list of sessions.
    "--no-session-persistence",
    "--json-schema",
];

/// Variables that belong to Claude Code and may stay. The first names the folder with the user's
/// login, the second is a login from their plan, the third a program that Claude Code needs on
/// Windows.
const KEPT_VARIABLES: [&str; 3] = [
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_GIT_BASH_PATH",
];

pub fn find_installed() -> Option<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    find_program(&Platform::current(), &path, |file| file.is_file())
}

/// Looks through `path` first and then where Claude Code's installers put it, as an app started
/// from the desktop doesn't get the user's PATH.
pub fn find_program(
    platform: &Platform,
    path: &OsStr,
    is_file: impl Fn(&Path) -> bool,
) -> Option<PathBuf> {
    let home = &platform.home;
    let in_home = |folders: &[&str]| -> Vec<PathBuf> {
        folders.iter().map(|folder| home.join(folder)).collect()
    };
    let (name, usual) = match platform.os {
        Os::Windows => (
            "claude.exe",
            in_home(&[".local/bin", "AppData/Local/Microsoft/WinGet/Links"]),
        ),
        _ => {
            let mut usual = in_home(&[".local/bin", ".claude/local", ".npm-global/bin"]);
            usual.extend(TOOL_FOLDERS.iter().map(PathBuf::from));
            usual.extend(node_folders(home));
            ("claude", usual)
        }
    };
    std::env::split_paths(path)
        .chain(usual)
        // A relative folder would depend on where the app was started.
        .filter(|folder| folder.is_absolute())
        .map(|folder| folder.join(name))
        .find(|program| is_file(program))
}

/// Where nvm keeps programs that were installed with npm, the newest first.
fn node_folders(home: &Path) -> Vec<PathBuf> {
    let versions = std::fs::read_dir(home.join(".nvm/versions/node"));
    let mut folders: Vec<PathBuf> = versions
        .into_iter()
        .flatten()
        .filter_map(|version| Some(version.ok()?.path().join("bin")))
        .collect();
    folders.sort_by_key(|folder| std::cmp::Reverse(node_version(folder)));
    folders
}

fn node_version(folder: &Path) -> Option<semver::Version> {
    let version = folder.parent()?.file_name()?.to_str()?;
    semver::Version::parse(version.strip_prefix('v')?).ok()
}

/// Asks one question, in an empty folder that is deleted afterwards. The message goes in through
/// stdin, as other users of the computer can see the arguments of a program.
pub async fn run(
    program: &Path,
    instructions: &str,
    message: &str,
    limits: &Limits,
    stop: &Stop,
) -> Result<Ended, RunError> {
    let folder = tempfile::Builder::new().prefix("backyard-").tempdir()?;
    let instructions_file = folder.path().join("instructions.md");
    std::fs::write(&instructions_file, instructions)?;
    let empty = folder.path().join("empty");
    std::fs::create_dir(&empty)?;

    let mut command = Command::new(program);
    #[cfg(target_os = "linux")]
    if let Some(app_image) = crate::app_image::AppImage::running() {
        app_image.restore_environment(command.as_std_mut());
    }
    #[cfg(windows)]
    command.creation_flags(crate::engine_start::CREATE_NO_WINDOW);
    for name in removed_variables(std::env::vars_os().map(|(name, _)| name)) {
        command.env_remove(name);
    }
    command
        .args(OPTIONS)
        .arg(ANSWER_SCHEMA)
        .arg("--system-prompt-file")
        .arg(&instructions_file)
        .current_dir(&empty)
        .env("PATH", search_path(program))
        .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
    process::run(command, message, limits, stop).await
}

/// A key or another provider in the environment would silently take the place of the user's own
/// login, and somebody else would pay.
fn removed_variables(names: impl Iterator<Item = OsString>) -> Vec<OsString> {
    let is_removed = |name: &OsString| {
        let name = name.to_string_lossy().to_uppercase();
        let is_claude = name.starts_with("ANTHROPIC_") || name.starts_with("CLAUDE");
        is_claude && !KEPT_VARIABLES.contains(&name.as_str())
    };
    names.filter(is_removed).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn finds_claude_in_the_path_first() {
        let home = tempfile::tempdir().unwrap();
        for version in ["v9.1.0", "v22.3.0", "junk"] {
            let folder = home.path().join(".nvm/versions/node").join(version);
            std::fs::create_dir_all(folder).unwrap();
        }
        let platform = Platform {
            os: Os::MacOs,
            home: home.path().into(),
            runtime_dir: None,
        };
        let find = |installed: &[&Path]| {
            let path = OsStr::new("relative:/custom/bin:/usr/bin");
            find_program(&platform, path, |file| installed.contains(&file))
        };
        let own = home.path().join(".local/bin/claude");
        let nvm = |version: &str| {
            let versions = home.path().join(".nvm/versions/node");
            versions.join(version).join("bin/claude")
        };
        let (old, new) = (nvm("v9.1.0"), nvm("v22.3.0"));
        let custom = Path::new("/custom/bin/claude");
        let homebrew = Path::new("/opt/homebrew/bin/claude");

        assert_eq!(find(&[&own, custom]).as_deref(), Some(custom));
        assert_eq!(find(&[homebrew, &own]).as_deref(), Some(own.as_path()));
        assert_eq!(find(&[homebrew]).as_deref(), Some(homebrew));
        assert_eq!(find(&[&old, &new]).as_deref(), Some(new.as_path()));
        assert_eq!(find(&[Path::new("relative/claude")]), None);
        assert_eq!(find(&[]), None);
    }

    #[test]
    fn removes_what_would_change_who_pays() {
        let names = [
            "PATH",
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_BASE_URL",
            "CLAUDECODE",
            "CLAUDE_CODE_USE_BEDROCK",
            "CLAUDE_CONFIG_DIR",
            "CLAUDE_CODE_OAUTH_TOKEN",
        ];
        assert_eq!(
            removed_variables(names.iter().map(OsString::from)),
            [
                "ANTHROPIC_API_KEY",
                "ANTHROPIC_AUTH_TOKEN",
                "ANTHROPIC_BASE_URL",
                "CLAUDECODE",
                "CLAUDE_CODE_USE_BEDROCK",
            ]
        );
    }
}
