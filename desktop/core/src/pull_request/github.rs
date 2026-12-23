//! How the app reaches GitHub for pull requests.

use reqwest::redirect::Policy;
use std::time::Duration;
use url::Url;

const TIMEOUT: Duration = Duration::from_secs(30);
const USER_AGENT: &str = "backyard-ci";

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
