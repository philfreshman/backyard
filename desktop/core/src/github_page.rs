//! Addresses of a repository's pages on GitHub. They are built here, so that the window never
//! names an address to open.

use serde::Deserialize;
use url::Url;

const GITHUB: &str = "https://github.com";

/// A page the setup guide links to.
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
    /// GitHub's own starter workflows.
    NewWorkflow,
}

impl RepositoryPage {
    pub fn url(self, repository: &str) -> Url {
        match self {
            Self::Runs => page_url(repository, ["actions"]),
            Self::Run { run_id } => {
                page_url(repository, ["actions", "runs", run_id.to_string().as_str()])
            }
            Self::NewWorkflow => page_url(repository, ["actions", "new"]),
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
            url(RepositoryPage::NewWorkflow),
            "https://github.com/octo/one/actions/new"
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
