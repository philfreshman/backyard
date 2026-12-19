//! Which `actions/runner` release jobs run with. GitHub only accepts recent runner versions, so
//! the app follows the latest release instead of pinning one.

use reqwest::redirect::Policy;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use url::Url;

/// GitHub's redirect from the latest release to its tag page.
pub const LATEST_RELEASE_URL: &str = "https://github.com/actions/runner/releases/latest";
/// How long a looked-up version is reused.
pub const CACHE_FOR: Duration = Duration::from_secs(6 * 60 * 60);

#[derive(Debug, thiserror::Error)]
pub enum RunnerVersionError {
    #[error("could not look up the latest actions/runner release: {0}")]
    Request(#[from] reqwest::Error),
    #[error("could not read the latest actions/runner release from GitHub's answer")]
    Unrecognized,
}

/// Reads `2.330.0` from a redirect to `…/releases/tag/v2.330.0`.
pub fn version_from_location(location: &str) -> Option<String> {
    let tag = location.trim_end_matches('/').rsplit('/').next()?;
    let version = tag.strip_prefix('v')?;
    let parts: Vec<_> = version.split('.').collect();
    (parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())))
    .then(|| version.to_string())
}

/// Looks up the latest release at most every [`CACHE_FOR`]; keeps using the last known version
/// when GitHub can't be reached.
pub struct RunnerVersions {
    url: Url,
    http: reqwest::Client,
    cached: Mutex<Option<(String, Instant)>>,
}

impl RunnerVersions {
    pub fn new(url: Url) -> Self {
        Self {
            url,
            http: reqwest::Client::builder()
                .redirect(Policy::none())
                .timeout(Duration::from_secs(10))
                .build()
                .expect("static client settings"),
            cached: Mutex::new(None),
        }
    }

    pub async fn latest(&self) -> Result<String, RunnerVersionError> {
        if let Some((version, at)) = self.cached.lock().unwrap().clone() {
            if at.elapsed() < CACHE_FOR {
                return Ok(version);
            }
        }
        match self.look_up().await {
            Ok(version) => {
                *self.cached.lock().unwrap() = Some((version.clone(), Instant::now()));
                Ok(version)
            }
            Err(error) => match self.cached.lock().unwrap().clone() {
                Some((version, _)) => Ok(version),
                None => Err(error),
            },
        }
    }

    async fn look_up(&self) -> Result<String, RunnerVersionError> {
        let response = self.http.get(self.url.clone()).send().await?;
        response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|location| location.to_str().ok())
            .and_then(version_from_location)
            .ok_or(RunnerVersionError::Unrecognized)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::matchers::path;
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[test]
    fn reads_the_version_from_the_tag_url() {
        assert_eq!(
            version_from_location("https://github.com/actions/runner/releases/tag/v2.330.0"),
            Some("2.330.0".into())
        );
        for bad in [
            "https://github.com/actions/runner/releases",
            "https://github.com/actions/runner/releases/tag/2.330.0",
            "https://github.com/actions/runner/releases/tag/v2.330",
            "https://github.com/actions/runner/releases/tag/v2.330.0;rm",
        ] {
            assert_eq!(version_from_location(bad), None, "{bad}");
        }
    }

    async fn github(status: u16, location: Option<&str>) -> (MockServer, RunnerVersions) {
        let server = MockServer::start().await;
        let mut answer = ResponseTemplate::new(status);
        if let Some(location) = location {
            answer = answer.insert_header("location", location);
        }
        Mock::given(path("/actions/runner/releases/latest"))
            .respond_with(answer)
            .mount(&server)
            .await;
        let url = Url::parse(&format!("{}/actions/runner/releases/latest", server.uri())).unwrap();
        (server, RunnerVersions::new(url))
    }

    #[tokio::test]
    async fn follows_the_latest_release() {
        let (_server, versions) = github(
            302,
            Some("https://github.com/actions/runner/releases/tag/v2.330.0"),
        )
        .await;

        assert_eq!(versions.latest().await.unwrap(), "2.330.0");
    }

    #[tokio::test]
    async fn asks_github_once_within_the_cache_time() {
        let (server, versions) = github(
            302,
            Some("https://github.com/actions/runner/releases/tag/v2.330.0"),
        )
        .await;

        versions.latest().await.unwrap();
        versions.latest().await.unwrap();

        assert_eq!(server.received_requests().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn keeps_the_last_known_version_when_github_fails() {
        let (_server, versions) = github(500, None).await;
        *versions.cached.lock().unwrap() = Some((
            "2.329.0".into(),
            Instant::now() - CACHE_FOR - Duration::from_secs(1),
        ));

        assert_eq!(versions.latest().await.unwrap(), "2.329.0");
    }

    #[tokio::test]
    async fn fails_without_any_known_version() {
        let (_server, versions) = github(500, None).await;

        assert!(versions.latest().await.is_err());
    }
}
