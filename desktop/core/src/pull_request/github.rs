//! The few requests to GitHub's API that a pull request takes. All of them are about one repository.

use super::token::Token;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use reqwest::header::{HeaderMap, ACCEPT, RETRY_AFTER};
use reqwest::redirect::Policy;
use reqwest::{Method, RequestBuilder, Response, StatusCode};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;
use url::Url;

const TIMEOUT: Duration = Duration::from_secs(30);
const USER_AGENT: &str = "backyard-ci";
const JSON: &str = "application/vnd.github+json";
const VERSION_HEADER: &str = "x-github-api-version";
const VERSION: &str = "2026-03-10";
/// GitHub names a page here on which the user has to sign in to the organization.
const ORGANIZATION_SIGN_IN_HEADER: &str = "x-github-sso";
const REQUESTS_LEFT_HEADER: &str = "x-ratelimit-remaining";
/// How GitHub says that the App, not the user, lacks access.
const NOT_FOR_THE_APP: &str = "Resource not accessible by integration";
const MOST_PER_PAGE: &str = "100";
/// GitHub doesn't always add a header when an app does too much in a short time.
const TOO_MUCH_AT_ONCE: &str = "secondary rate limit";
/// Plain files in Git's words: one that can't be executed, and one that can.
const PLAIN_FILE_MODES: [&str; 2] = ["100644", "100755"];

/// The only two addresses that ever get a token.
#[derive(Debug, Clone)]
pub struct Endpoints {
    pub github: Url,
    pub api: Url,
}

impl Default for Endpoints {
    fn default() -> Self {
        Self {
            github: Url::parse("https://github.com").expect("a valid address"),
            api: Url::parse("https://api.github.com").expect("a valid address"),
        }
    }
}

/// Never follows a redirect, which could lead elsewhere with a token.
pub fn http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(Policy::none())
        .timeout(TIMEOUT)
        .user_agent(USER_AGENT)
        .build()
        .expect("static client settings")
}

pub fn join(base: &Url, path: &str) -> Url {
    base.join(path).expect("a fixed path")
}

#[derive(Debug)]
pub enum ApiError {
    /// GitHub doesn't accept the token any more.
    SignedOut,
    /// Not there, or not for this user and App to see.
    NotFound,
    NotForTheApp,
    OrganizationSignIn,
    RateLimited,
    /// The repository was renamed or transferred.
    Moved,
    /// GitHub understood the request and said no.
    Refused(String),
    /// Nobody knows whether GitHub did what it was asked.
    Unclear(String),
}

pub type ApiResult<T> = Result<T, ApiError>;

impl From<reqwest::Error> for ApiError {
    fn from(error: reqwest::Error) -> Self {
        Self::Unclear(error.without_url().to_string())
    }
}

#[derive(Deserialize)]
pub struct Repository {
    pub default_branch: String,
    #[serde(default)]
    pub archived: bool,
    owner: Account,
    permissions: Option<Permissions>,
}

impl Repository {
    /// None if GitHub doesn't say it.
    pub fn user_can_write(&self) -> Option<bool> {
        self.permissions
            .as_ref()
            .map(|permissions| permissions.push)
    }
}

#[derive(Deserialize)]
struct Permissions {
    push: bool,
}

#[derive(Deserialize)]
struct Account {
    login: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Named {
    pub sha: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Commit {
    pub sha: String,
    pub tree: Named,
    pub parents: Vec<Named>,
}

/// A file or folder in a tree.
#[derive(Deserialize)]
struct Entry {
    path: String,
    mode: String,
    sha: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub struct PullRequest {
    pub number: u64,
}

#[derive(Deserialize)]
struct Installations {
    installations: Vec<Installation>,
}

#[derive(Deserialize)]
struct Installation {
    account: Option<Account>,
    suspended_at: Option<String>,
}

/// GitHub as the signed-in user sees it, for one repository.
pub struct RepositoryApi<'a> {
    pub http: &'a reqwest::Client,
    pub api: &'a Url,
    pub token: Token,
    /// `owner/name`
    pub name: &'a str,
}

impl RepositoryApi<'_> {
    pub async fn repository(&self) -> ApiResult<Repository> {
        self.get(&[], &[]).await
    }

    /// The commit a branch is at, or None if there is no such branch.
    pub async fn branch(&self, name: &str) -> ApiResult<Option<String>> {
        #[derive(Deserialize)]
        struct Reference {
            object: Named,
        }
        let path: Vec<_> = ["git", "ref", "heads"]
            .into_iter()
            .chain(name.split('/'))
            .collect();
        match self.get::<Reference>(&path, &[]).await {
            Ok(reference) => Ok(Some(reference.object.sha)),
            Err(ApiError::NotFound) => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub async fn commit(&self, sha: &str) -> ApiResult<Commit> {
        self.get(&["git", "commits", sha], &[]).await
    }

    /// The text of a file as it is in `commit`, read the way the worker reads it.
    pub async fn file(&self, path: &[&str], commit: &str) -> ApiResult<String> {
        #[derive(Deserialize)]
        struct File {
            content: String,
        }
        let path: Vec<_> = std::iter::once("contents")
            .chain(path.iter().copied())
            .collect();
        let file: File = self.get(&path, &[("ref", commit)]).await?;
        // GitHub breaks the lines of its base64.
        let packed: String = file.content.split_whitespace().collect();
        let bytes = STANDARD
            .decode(packed)
            .map_err(|_| ApiError::Refused("the file could not be read".into()))?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    /// Git's mode of a plain file below the tree `base`, or None if it is something else, such as a
    /// link. Reading its text doesn't tell: GitHub then answers with the text of the link's target.
    pub async fn plain_file_mode(&self, base: &str, path: &[&str]) -> ApiResult<Option<String>> {
        #[derive(Deserialize)]
        struct Tree {
            tree: Vec<Entry>,
        }
        let mut sha = base.to_string();
        let mut mode = String::new();
        for name in path {
            let folder: Tree = self.get(&["git", "trees", &sha], &[]).await?;
            let Some(entry) = folder.tree.into_iter().find(|entry| entry.path == *name) else {
                return Ok(None);
            };
            (sha, mode) = (entry.sha, entry.mode);
        }
        Ok(PLAIN_FILE_MODES.contains(&mode.as_str()).then_some(mode))
    }

    /// The files of `base` with one of them replaced. It stays invisible until a branch has it.
    pub async fn create_tree(
        &self,
        base: &str,
        path: &[&str],
        mode: &str,
        text: &str,
    ) -> ApiResult<Named> {
        let file = json!({
            "path": path.join("/"), "mode": mode, "type": "blob", "content": text
        });
        let body = json!({ "base_tree": base, "tree": [file] });
        self.post(&["git", "trees"], body).await
    }

    pub async fn create_commit(
        &self,
        message: &str,
        tree: &str,
        parent: &str,
    ) -> ApiResult<Commit> {
        let body = json!({ "message": message, "tree": tree, "parents": [parent] });
        self.post(&["git", "commits"], body).await
    }

    pub async fn create_branch(&self, name: &str, commit: &str) -> ApiResult<()> {
        let body = json!({ "ref": format!("refs/heads/{name}"), "sha": commit });
        self.send(self.request(Method::POST, &["git", "refs"]).json(&body))
            .await?;
        Ok(())
    }

    pub async fn delete_branch(&self, name: &str) -> ApiResult<()> {
        let path: Vec<_> = ["git", "refs", "heads"]
            .into_iter()
            .chain(name.split('/'))
            .collect();
        self.send(self.request(Method::DELETE, &path)).await?;
        Ok(())
    }

    pub async fn open_pull_request(
        &self,
        repository: &Repository,
        branch: &str,
    ) -> ApiResult<Option<PullRequest>> {
        let head = format!("{}:{branch}", repository.owner.login);
        let query = [
            ("state", "open"),
            ("head", head.as_str()),
            ("base", repository.default_branch.as_str()),
        ];
        let found: Vec<PullRequest> = self.get(&["pulls"], &query).await?;
        Ok(found.first().copied())
    }

    pub async fn create_pull_request(
        &self,
        title: &str,
        body: &str,
        head: &str,
        base: &str,
    ) -> ApiResult<PullRequest> {
        let body = json!({ "title": title, "body": body, "head": head, "base": base });
        self.post(&["pulls"], body).await
    }

    /// The paths that a pull request changes; of a long list only the start.
    pub async fn changed_files(&self, pull_request: PullRequest) -> ApiResult<Vec<String>> {
        #[derive(Deserialize)]
        struct Changed {
            filename: String,
        }
        let number = pull_request.number.to_string();
        let path = ["pulls", number.as_str(), "files"];
        let changed: Vec<Changed> = self.get(&path, &[]).await?;
        Ok(changed.into_iter().map(|file| file.filename).collect())
    }

    /// Whether the App is installed and active for the repository's owner.
    pub async fn is_app_installed(&self) -> ApiResult<bool> {
        let request = self
            .http
            .get(join(self.api, "user/installations"))
            .query(&[("per_page", MOST_PER_PAGE)]);
        let found: Installations = read(self.send(self.signed(request)).await?).await?;
        let owner = self.name.split('/').next().unwrap_or_default();
        Ok(found.installations.iter().any(|installation| {
            let account = installation.account.as_ref();
            installation.suspended_at.is_none()
                && account.is_some_and(|account| account.login.eq_ignore_ascii_case(owner))
        }))
    }

    async fn get<T: DeserializeOwned>(
        &self,
        path: &[&str],
        query: &[(&str, &str)],
    ) -> ApiResult<T> {
        read(
            self.send(self.request(Method::GET, path).query(query))
                .await?,
        )
        .await
    }

    async fn post<T: DeserializeOwned>(&self, path: &[&str], body: Value) -> ApiResult<T> {
        read(
            self.send(self.request(Method::POST, path).json(&body))
                .await?,
        )
        .await
    }

    /// A request about this repository. Whatever the names contain, it stays on GitHub's API.
    fn request(&self, method: Method, path: &[&str]) -> RequestBuilder {
        let mut url = self.api.clone();
        url.path_segments_mut()
            .expect("an address with a path")
            .clear()
            .push("repos")
            .extend(self.name.split('/'))
            .extend(path);
        self.signed(self.http.request(method, url))
    }

    fn signed(&self, request: RequestBuilder) -> RequestBuilder {
        request
            .bearer_auth(self.token.expose())
            .header(ACCEPT, JSON)
            .header(VERSION_HEADER, VERSION)
    }

    async fn send(&self, request: RequestBuilder) -> ApiResult<Response> {
        let response = request.send().await?;
        if response.status().is_success() {
            return Ok(response);
        }
        Err(error_of(response).await)
    }
}

async fn read<T: DeserializeOwned>(response: Response) -> ApiResult<T> {
    Ok(response.json().await?)
}

async fn error_of(response: Response) -> ApiError {
    let status = response.status();
    let headers = response.headers().clone();
    let message = message_of(response).await;
    match status {
        StatusCode::UNAUTHORIZED => ApiError::SignedOut,
        StatusCode::NOT_FOUND => ApiError::NotFound,
        StatusCode::TOO_MANY_REQUESTS => ApiError::RateLimited,
        StatusCode::FORBIDDEN if headers.contains_key(ORGANIZATION_SIGN_IN_HEADER) => {
            ApiError::OrganizationSignIn
        }
        StatusCode::FORBIDDEN
            if has_no_requests_left(&headers) || message.contains(TOO_MUCH_AT_ONCE) =>
        {
            ApiError::RateLimited
        }
        StatusCode::FORBIDDEN if message.contains(NOT_FOR_THE_APP) => ApiError::NotForTheApp,
        _ if status.is_redirection() => ApiError::Moved,
        _ if status.is_server_error() => ApiError::Unclear(message),
        _ => ApiError::Refused(message),
    }
}

fn has_no_requests_left(headers: &HeaderMap) -> bool {
    headers.contains_key(RETRY_AFTER)
        || headers
            .get(REQUESTS_LEFT_HEADER)
            .is_some_and(|left| left == "0")
}

/// What GitHub says went wrong, for the user to read.
async fn message_of(response: Response) -> String {
    #[derive(Deserialize)]
    struct Problem {
        message: Option<String>,
        #[serde(default)]
        errors: Vec<Value>,
    }
    let status = response.status();
    let Ok(Problem {
        message: Some(message),
        errors,
    }) = response.json().await
    else {
        return format!("status {}", status.as_u16());
    };
    let details: Vec<_> = errors
        .iter()
        .filter_map(|error| error.get("message").unwrap_or(error).as_str())
        .collect();
    match details.is_empty() {
        true => message,
        false => format!("{message}: {}", details.join(", ")),
    }
}
