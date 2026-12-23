//! Hands a suggested workflow over to GitHub's page for a new file, where the user commits it.
//! Unlike the editor of a file that exists, that page can be filled in through its address.

use crate::github_page::{page_url, parts, RepositoryPage};
use crate::workflow::Starter;
use crate::workflow_edit::WORKFLOW_FOLDER;
use serde::Serialize;
use url::Url;

/// GitHub takes a bit more than 5000 characters, but Windows opens no address over 2083.
const MAX_ADDRESS_LENGTH: usize = 2000;

/// What the user finds in the browser.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Creation {
    /// The whole file.
    FilledIn,
    /// Its name. The text is in the clipboard, as it is too long for an address.
    NameFilledIn,
    /// GitHub's page for new workflows, as the default branch is unknown. The text is in the
    /// clipboard.
    WorkflowPage,
}

impl Starter {
    /// Opens GitHub. Copies the text only if it can't be filled in, and then opens nothing if
    /// that fails: the user would paste whatever was in the clipboard before.
    pub fn hand_over(
        &self,
        repository: &str,
        copy: impl FnOnce(String) -> Result<(), String>,
        open: impl FnOnce(&str) -> Result<(), String>,
    ) -> Result<Creation, String> {
        let (creation, url) = self.page(repository);
        if creation != Creation::FilledIn {
            copy(self.text.clone())?;
        }
        open(url.as_str())?;
        Ok(creation)
    }

    fn page(&self, repository: &str) -> (Creation, Url) {
        let Some(branch) = &self.branch else {
            let page = RepositoryPage::NewWorkflow.url(repository);
            return (Creation::WorkflowPage, page);
        };
        let page = page_url(repository, std::iter::once("new").chain(parts(branch)));
        let path = [&WORKFLOW_FOLDER[..], &[&self.file]].concat().join("/");
        let filled_in = with_query(&page, &[("filename", &path), ("value", &self.text)]);
        if filled_in.as_str().len() <= MAX_ADDRESS_LENGTH {
            return (Creation::FilledIn, filled_in);
        }
        let named = with_query(&page, &[("filename", &path)]);
        (Creation::NameFilledIn, named)
    }
}

fn with_query(page: &Url, pairs: &[(&str, &str)]) -> Url {
    let mut url = page.clone();
    url.query_pairs_mut().extend_pairs(pairs);
    // It writes a space as a plus, which not every reader of an address takes for one. A plus in
    // the text is encoded already.
    let query = url.query().map(|query| query.replace('+', "%20"));
    url.set_query(query.as_deref());
    url
}
