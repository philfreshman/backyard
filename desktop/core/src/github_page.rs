//! Addresses of a repository's pages on GitHub. They are built here, so that the window never
//! names an address to open.

use serde::Deserialize;
use url::Url;

const GITHUB: &str = "https://github.com";

/// A page the window links to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(
    tag = "name",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum RepositoryPage {
    /// All runs of the repository.
    Runs,
    Run {
        run_id: u64,
    },
    /// One job of a run, with its log.
    Job {
        run_id: u64,
        job_id: u64,
    },
    /// GitHub's own starter workflows.
    NewWorkflow,
    PullRequest {
        number: u64,
    },
}

impl RepositoryPage {
    pub fn url(self, repository: &str) -> Url {
        match self {
            Self::Runs => page_url(repository, ["actions"]),
            Self::Run { run_id } => {
                page_url(repository, ["actions", "runs", run_id.to_string().as_str()])
            }
            Self::Job { run_id, job_id } => {
                let (run, job) = (run_id.to_string(), job_id.to_string());
                page_url(repository, ["actions", "runs", &run, "job", &job])
            }
            Self::NewWorkflow => page_url(repository, ["actions", "new"]),
            Self::PullRequest { number } => {
                page_url(repository, ["pull", number.to_string().as_str()])
            }
        }
    }
}

/// A page about the access of the App for pull requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AccessPage {
    /// Where the user types the code of a sign-in.
    EnterCode,
    /// Installs the App, or adds a repository to it.
    ChooseRepositories,
    /// Where the user takes the access away again.
    ManageAccess,
}

impl AccessPage {
    /// `app` is the App's URL name (github.com/apps/<app>).
    pub fn url(self, app: &str) -> Url {
        match self {
            Self::EnterCode => page_url("login", ["device"]),
            Self::ChooseRepositories => page_url("apps", [app, "installations", "new"]),
            Self::ManageAccess => page_url("settings", ["apps", "authorizations"]),
        }
    }
}

/// The page of `repository` at `path`. Always on GitHub, whatever the names contain.
pub fn page_url<'a>(repository: &str, path: impl IntoIterator<Item = &'a str>) -> Url {
    let mut url = Url::parse(GITHUB).expect("a valid address");
    url.path_segments_mut()
        .expect("an address with a path")
        .clear()
        .extend(parts(repository))
        .extend(path);
    url
}

/// GitHub takes the slashes in a repository or branch name as they are.
pub fn parts(name: &str) -> impl Iterator<Item = &str> {
    name.split('/').filter(|part| !part.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_pages_of_the_repository() {
        let url = |page: RepositoryPage| page.url("octo/one").to_string();

        assert_eq!(
            url(RepositoryPage::Runs),
            "https://github.com/octo/one/actions"
        );
        assert_eq!(
            url(RepositoryPage::Run { run_id: 42 }),
            "https://github.com/octo/one/actions/runs/42"
        );
        assert_eq!(
            url(RepositoryPage::Job {
                run_id: 42,
                job_id: 9001
            }),
            "https://github.com/octo/one/actions/runs/42/job/9001"
        );
        assert_eq!(
            url(RepositoryPage::NewWorkflow),
            "https://github.com/octo/one/actions/new"
        );
        assert_eq!(
            url(RepositoryPage::PullRequest { number: 7 }),
            "https://github.com/octo/one/pull/7"
        );
    }

    #[test]
    fn opens_the_pages_about_access() {
        let url = |page: AccessPage| page.url("some-app").to_string();

        assert_eq!(
            url(AccessPage::EnterCode),
            "https://github.com/login/device"
        );
        assert_eq!(
            url(AccessPage::ChooseRepositories),
            "https://github.com/apps/some-app/installations/new"
        );
        assert_eq!(
            url(AccessPage::ManageAccess),
            "https://github.com/settings/apps/authorizations"
        );
    }

    #[test]
    fn stays_on_github_whatever_the_name_is() {
        for odd in [
            "//evil.test/x",
            "https://evil.test",
            "..",
            "a?b#c/@evil.test",
        ] {
            let url = RepositoryPage::Runs.url(odd);
            assert_eq!(url.host_str(), Some("github.com"), "{url}");
            assert_eq!((url.query(), url.fragment()), (None, None), "{url}");
        }
    }

    #[test]
    fn reads_the_page_the_window_asks_for() {
        assert_eq!(
            serde_json::from_str::<RepositoryPage>(r#"{"name":"run","runId":42}"#).unwrap(),
            RepositoryPage::Run { run_id: 42 }
        );
        assert_eq!(
            serde_json::from_str::<RepositoryPage>(r#"{"name":"newWorkflow"}"#).unwrap(),
            RepositoryPage::NewWorkflow
        );
    }
}
