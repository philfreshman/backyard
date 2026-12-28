//! The problem report (docs/desktop.md): what the user can save as a file and attach to a bug
//! report. The user sees every part first, and the file has exactly what was shown.

use crate::connection::ConnectionStatus;
use crate::engine::{EngineHealth, EngineStatus};
use crate::redact::{self, Names};
use crate::settings::Settings;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};
use time::OffsetDateTime;

/// What a report is made of.
pub struct Facts {
    pub app_version: String,
    pub system: String,
    pub status: ConnectionStatus,
    pub engine: EngineStatus,
    pub settings: Result<Settings, String>,
    pub log: String,
    /// The repositories the app knows. The report also finds those that the log names.
    pub repositories: Vec<String>,
    pub home: PathBuf,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PartId {
    Versions,
    Engine,
    Settings,
    Log,
}

/// One part, as it is shown and as it is saved.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Part {
    pub id: PartId,
    pub title: &'static str,
    pub text: String,
    /// The same text without the names of repositories.
    pub text_without_names: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    /// Tells it from one that was made later.
    pub id: u64,
    pub parts: Vec<Part>,
}

/// What the user wants to have in the file.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportChoice {
    pub id: u64,
    pub parts: Vec<PartId>,
    pub hide_repositories: bool,
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum ReportError {
    #[error("this report is no longer the latest one; open it again")]
    Outdated,
    #[error("choose at least one part")]
    Empty,
}

/// Keeps the report that is shown, so that the file can't differ from it.
#[derive(Default)]
pub struct ProblemReports {
    latest: Mutex<Option<Report>>,
    last_id: AtomicU64,
}

impl ProblemReports {
    pub fn prepare(&self, facts: Facts) -> Report {
        let report = Report {
            id: self.last_id.fetch_add(1, Ordering::Relaxed) + 1,
            parts: parts(&facts),
        };
        *self.latest.lock().unwrap() = Some(report.clone());
        report
    }

    /// The text of the file.
    pub fn file(&self, choice: &ReportChoice) -> Result<String, ReportError> {
        let latest = self.latest.lock().unwrap();
        let report = latest
            .as_ref()
            .filter(|report| report.id == choice.id)
            .ok_or(ReportError::Outdated)?;
        let sections: Vec<_> = report
            .parts
            .iter()
            .filter(|part| choice.parts.contains(&part.id))
            .map(|part| section(part, choice.hide_repositories))
            .collect();
        if sections.is_empty() {
            return Err(ReportError::Empty);
        }
        Ok(sections.join("\n"))
    }
}

/// The name that the file gets unless the user chooses another one.
pub fn file_name() -> String {
    format!("backyard-report-{}.txt", OffsetDateTime::now_utc().date())
}

fn section(part: &Part, hide_repositories: bool) -> String {
    let text = if hide_repositories {
        &part.text_without_names
    } else {
        &part.text
    };
    format!("==== {} ====\n\n{text}\n", part.title)
}

fn parts(facts: &Facts) -> Vec<Part> {
    let texts = [
        (PartId::Versions, "Versions", versions_text(facts)),
        (
            PartId::Engine,
            "Container engine",
            engine_text(&facts.engine),
        ),
        (PartId::Settings, "Settings", settings_text(&facts.settings)),
        (PartId::Log, "App log", log_text(&facts.log)),
    ]
    .map(|(id, title, text)| {
        let text = redact::without_secrets(&text);
        (id, title, redact::without_home(&text, &facts.home))
    });
    let repositories = all_repositories(facts, &texts.each_ref().map(|(.., text)| text.as_str()));
    let user = user_name(&facts.home);
    let shown = names_to_show(&repositories, user.as_deref());
    let hidden = names_to_hide(&repositories, user.as_deref());
    texts
        .into_iter()
        .map(|(id, title, text)| Part {
            id,
            title,
            text_without_names: hidden.replace(&text),
            text: shown.replace(&text),
        })
        .collect()
}

fn versions_text(facts: &Facts) -> String {
    format!(
        "Backyard {}\n{}\nConnection to the server: {}",
        facts.app_version,
        facts.system,
        facts.status.label()
    )
}

fn engine_text(status: &EngineStatus) -> String {
    let health = match &status.health {
        EngineHealth::Healthy {
            product,
            version,
            api_version,
        } => format!("Connected: {product} {version} (API {api_version})"),
        EngineHealth::Unreachable { error } => format!("Not reachable: {error}"),
    };
    let socket = status.socket.as_deref().unwrap_or("none");
    let engines: String = status
        .engines
        .iter()
        .map(|engine| {
            let socket = engine.socket.as_deref().unwrap_or("not found");
            format!("\n{}: {socket}", engine.label)
        })
        .collect();
    format!("{health}\nSocket: {socket}\n\nLooked for:{engines}")
}

fn settings_text(settings: &Result<Settings, String>) -> String {
    match settings {
        Ok(settings) => serde_json::to_string_pretty(settings).expect("settings serialize"),
        Err(error) => format!("The settings can't be read: {error}"),
    }
}

fn log_text(log: &str) -> String {
    match log.trim_end() {
        "" => "The log is empty.".into(),
        log => log.into(),
    }
}

/// Where a repository's name can stand in an error text or in the app's own messages. A cache
/// volume has its name as well ([`crate::cache`]).
static NAMED_REPOSITORY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)(?:repository (?:name )?"?|github\.com/(?:repos/)?|github\.com:)([\w.-]+)/([\w.-]+)|backyard-ci-cache-([\w-]+?)--([\w.-]+?)-(?:tools|packages|workspace)\b"#,
    )
    .expect("the pattern is part of the program")
});

/// Repositories that everybody's app has to do with. They say nothing about the user.
const PUBLIC_REPOSITORIES: [&str; 2] = ["actions/runner", "philfreshman/backyard"];

/// How the addresses of GitHub's own pages begin, where a repository's have its owner. Nobody can
/// have one of these names.
const GITHUB_PAGES: [&str; 5] = ["app", "apps", "login", "settings", "user"];

/// Every repository the app knows or one of the `texts` names, once each. Their order gives them
/// their numbers.
fn all_repositories(facts: &Facts, texts: &[&str]) -> Vec<(String, String)> {
    let configured = facts.settings.iter().flat_map(|settings| {
        let with_image = settings.repository_images.keys();
        with_image
            .chain(settings.notifications.keys())
            .chain(&settings.dismissed_images)
    });
    let known = facts.repositories.iter().chain(configured).cloned();
    let named = texts.iter().flat_map(|text| named_repositories(text));
    let mut seen = BTreeSet::new();
    known
        .chain(named)
        .filter(|name| seen.insert(name.to_lowercase()))
        .filter_map(|name| {
            let (owner, name) = name.split_once('/')?;
            Some((owner.to_string(), name.to_string()))
        })
        .collect()
}

fn named_repositories(text: &str) -> Vec<String> {
    NAMED_REPOSITORY
        .captures_iter(text)
        .filter_map(|found| {
            let owner = found.get(1).or(found.get(3))?.as_str();
            if GITHUB_PAGES.contains(&owner.to_lowercase().as_str()) {
                return None;
            }
            let name = found.get(2).or(found.get(4))?.as_str();
            // The end of a sentence, or of the address of a clone.
            let name = name.trim_end_matches('.').trim_end_matches(".git");
            Some(format!("{owner}/{name}"))
        })
        .filter(|name| !PUBLIC_REPOSITORIES.contains(&name.to_lowercase().as_str()))
        .collect()
}

const USER: &str = "[user]";

fn user_name(home: &Path) -> Option<String> {
    // Not `file_name`, which only knows the separator of the system it runs on.
    let home = home.to_string_lossy();
    let name = home.rsplit(['/', '\\']).find(|part| !part.is_empty())?;
    says_something(name).then(|| name.to_string())
}

/// The user's name goes in any case, but many people have the same one on GitHub. There it is a
/// part of a repository's name, and the user chose to show those.
fn names_to_show(repositories: &[(String, String)], user: Option<&str>) -> Names {
    let kept = repositories.iter().flat_map(|(owner, name)| {
        spellings(owner, name).map(|spelling| (spelling.clone(), spelling))
    });
    Names::new(hidden_user(user).chain(kept))
}

fn names_to_hide(repositories: &[(String, String)], user: Option<&str>) -> Names {
    let owners: BTreeSet<_> = repositories
        .iter()
        .map(|(owner, _)| owner.to_lowercase())
        .collect();
    let whole = (1..).zip(repositories).flat_map(|(number, (owner, name))| {
        spellings(owner, name).map(|spelling| (spelling, format!("repository-{number}")))
    });
    let names = (1..)
        .zip(repositories)
        .filter(|(_, (_, name))| says_something(name))
        .map(|(number, (_, name))| (name.clone(), format!("repository-{number}")));
    let owners = (1..)
        .zip(owners)
        .filter(|(_, owner)| says_something(owner))
        .map(|(number, owner)| (owner, format!("owner-{number}")));
    Names::new(hidden_user(user).chain(whole).chain(names).chain(owners))
}

fn hidden_user(user: Option<&str>) -> impl Iterator<Item = (String, String)> {
    user.map(|user| (user.to_string(), USER.to_string()))
        .into_iter()
}

/// As GitHub writes it, in the name of a cache volume, and in an address.
fn spellings(owner: &str, name: &str) -> [String; 3] {
    ["/", "--", "%2F"].map(|separator| format!("{owner}{separator}{name}"))
}

const SHORTEST_NAME: usize = 3;

/// Words that Backyard, the system and engines use themselves. As a name they give nothing away,
/// but replacing them would make a report unreadable.
const EVERYDAY_WORDS: [&str; 48] = [
    "action",
    "actions",
    "admin",
    "and",
    "api",
    "app",
    "auto",
    "backyard",
    "cache",
    "code",
    "connection",
    "container",
    "default",
    "desktop",
    "docker",
    "engine",
    "error",
    "for",
    "github",
    "home",
    "image",
    "info",
    "job",
    "jobs",
    "kind",
    "library",
    "linux",
    "log",
    "macos",
    "main",
    "mode",
    "node",
    "online",
    "repository",
    "run",
    "runner",
    "server",
    "settings",
    "socket",
    "test",
    "the",
    "tools",
    "ubuntu",
    "update",
    "user",
    "warn",
    "web",
    "worker",
];

fn says_something(name: &str) -> bool {
    name.chars().count() >= SHORTEST_NAME
        && name.chars().any(char::is_alphabetic)
        && !EVERYDAY_WORDS.contains(&name.to_lowercase().as_str())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::{DetectedEngine, EngineChoice, EngineKind};
    use crate::settings::NotifyWhen;
    use std::collections::BTreeMap;

    const EVERY_PART: [PartId; 4] = [
        PartId::Versions,
        PartId::Engine,
        PartId::Settings,
        PartId::Log,
    ];

    fn facts() -> Facts {
        let engine = |kind: EngineKind, socket: Option<&str>| DetectedEngine {
            kind,
            label: kind.label(),
            socket: socket.map(Into::into),
        };
        Facts {
            app_version: "0.2.0".into(),
            system: "macOS 27.3 (aarch64)".into(),
            status: ConnectionStatus::Online,
            engine: EngineStatus {
                choice: EngineChoice::Auto,
                engines: vec![
                    engine(
                        EngineKind::OrbStack,
                        Some("/Users/mira/.orbstack/run/docker.sock"),
                    ),
                    engine(EngineKind::Podman, None),
                ],
                socket: Some("/Users/mira/.orbstack/run/docker.sock".into()),
                health: EngineHealth::Healthy {
                    product: "Docker Engine - Community".into(),
                    version: "29.0.1".into(),
                    api_version: "1.52".into(),
                },
            },
            settings: Ok(Settings::default()),
            log: "2026-12-24T09:15:02Z info  Backyard 0.2.0 started\n".into(),
            repositories: vec![],
            home: "/Users/mira".into(),
        }
    }

    fn text(report: &Report, id: PartId) -> &str {
        &report.parts.iter().find(|part| part.id == id).unwrap().text
    }

    fn all_without_names(report: &Report) -> String {
        let texts = report.parts.iter().map(|p| p.text_without_names.as_str());
        texts.collect::<Vec<_>>().join("\n")
    }

    fn choice(report: &Report, parts: &[PartId], hide_repositories: bool) -> ReportChoice {
        ReportChoice {
            id: report.id,
            parts: parts.to_vec(),
            hide_repositories,
        }
    }

    #[test]
    fn has_versions_engine_settings_and_log() {
        let report = ProblemReports::default().prepare(facts());

        assert_eq!(
            text(&report, PartId::Versions),
            "Backyard 0.2.0\nmacOS 27.3 (aarch64)\nConnection to the server: Online"
        );
        assert_eq!(
            text(&report, PartId::Engine),
            "Connected: Docker Engine - Community 29.0.1 (API 1.52)\n\
             Socket: ~/.orbstack/run/docker.sock\n\n\
             Looked for:\n\
             OrbStack: ~/.orbstack/run/docker.sock\n\
             Podman: not found"
        );
        let settings: Settings = serde_json::from_str(text(&report, PartId::Settings)).unwrap();
        assert_eq!(settings, Settings::default());
        assert_eq!(
            text(&report, PartId::Log),
            "2026-12-24T09:15:02Z info  Backyard 0.2.0 started"
        );
    }

    #[test]
    fn says_what_could_not_be_read() {
        let mut facts = facts();
        facts.settings = Err("/Users/mira/settings.json is corrupt".into());
        facts.log = String::new();
        facts.engine.socket = None;
        facts.engine.health = EngineHealth::Unreachable {
            error: "no container engine found".into(),
        };

        let report = ProblemReports::default().prepare(facts);

        assert_eq!(
            text(&report, PartId::Settings),
            "The settings can't be read: ~/settings.json is corrupt"
        );
        assert_eq!(text(&report, PartId::Log), "The log is empty.");
        assert!(text(&report, PartId::Engine)
            .starts_with("Not reachable: no container engine found\nSocket: none\n"));
    }

    #[test]
    fn the_file_has_exactly_the_parts_that_were_shown() {
        let reports = ProblemReports::default();
        let mut facts = facts();
        facts.repositories = vec!["octo/hush-plan".into()];
        facts.log = "job of repository octo/hush-plan".into();
        let report = reports.prepare(facts);

        let file = reports.file(&choice(&report, &EVERY_PART, false)).unwrap();
        for part in &report.parts {
            assert!(file.contains(&format!("==== {} ====\n\n{}\n", part.title, part.text)));
        }
        let file = reports
            .file(&choice(&report, &[PartId::Log], true))
            .unwrap();
        assert_eq!(
            file,
            "==== App log ====\n\njob of repository repository-1\n"
        );
    }

    #[test]
    fn suggests_a_file_name_with_the_date() {
        // Such as backyard-report-2026-12-24.txt.
        let expected = Regex::new(r"^backyard-report-\d{4}-\d\d-\d\d\.txt$").unwrap();

        assert!(expected.is_match(&file_name()), "{}", file_name());
    }

    #[test]
    fn refuses_a_file_that_nobody_saw() {
        let reports = ProblemReports::default();
        let first = reports.prepare(facts());
        let second = reports.prepare(facts());

        assert_eq!(
            reports.file(&choice(&first, &EVERY_PART, false)),
            Err(ReportError::Outdated)
        );
        assert_eq!(
            reports.file(&choice(&second, &[], false)),
            Err(ReportError::Empty)
        );
        assert!(reports.file(&choice(&second, &EVERY_PART, false)).is_ok());
    }

    #[test]
    fn hides_the_names_of_repositories_everywhere_and_always_the_same_way() {
        let mut facts = facts();
        facts.repositories = vec!["octo/hush-plan".into(), "octo/Tidepool".into()];
        facts.settings = Ok(Settings {
            repository_images: BTreeMap::from([
                ("octo/tidepool".into(), "ghcr.io/octo/tidepool-ci:1".into()),
                ("acme-labs/ledger".into(), "node:22".into()),
            ]),
            ..Settings::default()
        });
        facts.log = [
            "job 2 of run 1: arrived for repository octo/hush-plan",
            "could not create backyard-ci-cache-octo--hush-plan-tools: no space",
            "could not read ~/Projects/hush-plan/x",
            "GET https://api.github.com/repos/Octo/Tidepool/actions",
            // Unlinked since, so only the log still knows them.
            "run 7 of repository gone-org/old_thing: approved, asks for no image",
            "could not pull ghcr.io/gone-org/old_thing: denied",
            "could not create backyard-ci-cache-lost--relic.js-workspace",
            "cloning https://github.com/hidden-org/hidden-repo.git failed",
        ]
        .join("\n");

        let report = ProblemReports::default().prepare(facts);
        let hidden = all_without_names(&report);

        for name in [
            "octo",
            "hush-plan",
            "tidepool",
            "acme",
            "ledger",
            "gone-org",
            "old_thing",
            "lost",
            "relic",
            "hidden-org",
            "hidden-repo",
        ] {
            assert!(!hidden.to_lowercase().contains(name), "{name} in\n{hidden}");
        }
        for expected in [
            "arrived for repository repository-1\n",
            "backyard-ci-cache-repository-1-tools: no space",
            "~/Projects/repository-1/x",
            "/repos/repository-2/actions",
            r#""repository-2": "ghcr.io/repository-2-ci:1""#,
            r#""repository-3": "node:22""#,
        ] {
            assert!(hidden.contains(expected), "no {expected:?} in\n{hidden}");
        }
        // Shown as they are if the user doesn't mind.
        assert!(text(&report, PartId::Log).contains("repository octo/hush-plan\n"));
        assert!(text(&report, PartId::Settings).contains("acme-labs/ledger"));
    }

    /// `shown` is what stands in the hidden settings instead of the name.
    fn hides_the_name_in(settings: Settings, shown: &str) {
        let report = ProblemReports::default().prepare(Facts {
            settings: Ok(settings),
            ..facts()
        });

        assert!(text(&report, PartId::Settings).contains("octo/tidepool"));
        let hidden = all_without_names(&report);
        assert!(hidden.contains(shown), "{hidden}");
        for name in ["octo", "tidepool"] {
            assert!(!hidden.contains(name), "{name} in\n{hidden}");
        }
    }

    #[test]
    fn hides_a_repository_that_only_the_choice_of_notifications_names() {
        // Unlinked long ago, and its jobs have left the history and the log.
        let mut settings = Settings::default();
        settings.set_notifications("octo/tidepool", NotifyWhen::Never);

        hides_the_name_in(settings, r#""repository-1": "never""#);
    }

    #[test]
    fn hides_a_repository_that_only_a_dismissed_image_names() {
        let mut settings = Settings::default();
        settings.dismiss_image("octo/tidepool");

        hides_the_name_in(settings, r#""repository-1""#);
    }

    #[test]
    fn does_not_take_the_pages_of_github_itself_for_repositories() {
        let mut facts = facts();
        facts.log = [
            "sending request for url (https://github.com/login/oauth/access_token)",
            "could not open https://github.com/apps/backyard-ci/installations/new",
            "could not open https://github.com/settings/apps/authorizations",
            "GET https://api.github.com/user/installations",
            "could not remove container backyard-ci-1-2-runner: oauth login",
        ]
        .join("\n");
        let log = facts.log.clone();

        let report = ProblemReports::default().prepare(facts);

        assert_eq!(report.parts.last().unwrap().text_without_names, log);
    }

    #[test]
    fn a_repository_with_an_everyday_name_leaves_the_log_readable() {
        let mut facts = facts();
        facts.repositories = vec!["octo/app".into(), "octo/job".into(), "octo/7".into()];
        facts.log = "job 7 of run 1: arrived for repository octo/job, the app is fine".into();

        let report = ProblemReports::default().prepare(facts);

        let log = &report.parts.last().unwrap().text_without_names;
        assert_eq!(
            log,
            "job 7 of run 1: arrived for repository repository-2, the app is fine"
        );
    }

    #[test]
    fn never_has_the_name_of_the_user() {
        let mut facts = facts();
        facts.repositories = vec!["mira/tidepool".into()];
        facts.log = "denied for Mira (mira.local), repository mira/tidepool, admiral".into();

        let report = ProblemReports::default().prepare(facts);

        let log = report.parts.last().unwrap();
        // Many people have the same name on GitHub, which is a part of the repository's.
        assert_eq!(
            log.text,
            "denied for [user] ([user].local), repository mira/tidepool, admiral"
        );
        assert!(!log.text_without_names.to_lowercase().contains("mira/"));
        assert!(log
            .text_without_names
            .contains("repository repository-1, admiral"));
    }
}
