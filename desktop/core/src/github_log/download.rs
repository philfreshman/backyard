//! Downloads a log straight from GitHub. The errors never have the address in them.

use super::address::LogAddress;
use reqwest::redirect::Policy;
use reqwest::{Client, StatusCode};
use std::time::Duration;
use url::Url;

/// Far more than the app keeps of a log. It only bounds how long a download can go on.
const MAX_BYTES: u64 = 200 * BYTES_PER_MB;
const BYTES_PER_MB: u64 = 1000 * 1000;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// How long the server may say nothing.
const READ_TIMEOUT: Duration = Duration::from_secs(30);
const TIMEOUT: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, thiserror::Error)]
pub enum DownloadError {
    /// The address isn't valid any more, or never was.
    #[error("GitHub didn't accept the address of the log. Please try again.")]
    Expired,
    #[error("there is nothing at the address of the log")]
    Missing,
    #[error("The worker named an address for the log that isn't one of GitHub's, so Backyard didn't open it.")]
    NotGithub,
    #[error("The log is larger than {} MB, which is more than Backyard downloads. You can read it on GitHub.", MAX_BYTES / BYTES_PER_MB)]
    TooLarge,
    #[error("GitHub answered with status {0} instead of the log. Please try again later.")]
    Refused(u16),
    #[error("The log couldn't be downloaded from GitHub: {0}")]
    Failed(reqwest::Error),
}

impl From<reqwest::Error> for DownloadError {
    fn from(error: reqwest::Error) -> Self {
        Self::Failed(error.without_url())
    }
}

pub struct Downloads {
    http: Client,
    trusted: fn(&LogAddress) -> Option<Url>,
    max_bytes: u64,
}

impl Default for Downloads {
    fn default() -> Self {
        Self {
            http: client(true),
            trusted: LogAddress::trusted,
            max_bytes: MAX_BYTES,
        }
    }
}

impl Downloads {
    /// Hands the log to `on_bytes` piece by piece, so that a long one is never in memory as a whole.
    pub async fn get(
        &self,
        address: &LogAddress,
        mut on_bytes: impl FnMut(&[u8]),
    ) -> Result<(), DownloadError> {
        let url = (self.trusted)(address).ok_or(DownloadError::NotGithub)?;
        let mut response = self.http.get(url).send().await?;
        match response.status() {
            StatusCode::OK => {}
            StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED => return Err(DownloadError::Expired),
            StatusCode::NOT_FOUND | StatusCode::GONE => return Err(DownloadError::Missing),
            other => return Err(DownloadError::Refused(other.as_u16())),
        }
        if response.content_length() > Some(self.max_bytes) {
            return Err(DownloadError::TooLarge);
        }
        let mut received = 0;
        while let Some(bytes) = response.chunk().await? {
            received += bytes.len() as u64;
            if received > self.max_bytes {
                return Err(DownloadError::TooLarge);
            }
            on_bytes(&bytes);
        }
        Ok(())
    }

    /// Also downloads from a test's own server.
    #[cfg(test)]
    pub(super) fn from_anywhere(max_bytes: u64) -> Self {
        Self {
            http: client(false),
            trusted: LogAddress::untrusted,
            max_bytes,
        }
    }
}

/// Never follows a redirect, which could lead away from the servers that are trusted.
fn client(https_only: bool) -> Client {
    Client::builder()
        .redirect(Policy::none())
        .https_only(https_only)
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(READ_TIMEOUT)
        .timeout(TIMEOUT)
        .build()
        .expect("static client settings")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use wiremock::matchers::path;
    use wiremock::{Mock, MockServer, ResponseTemplate};

    async fn download(
        downloads: &Downloads,
        answer: ResponseTemplate,
    ) -> Result<String, DownloadError> {
        let server = MockServer::start().await;
        Mock::given(path("/log"))
            .respond_with(answer)
            .mount(&server)
            .await;
        get(downloads, &format!("{}/log?sig=horse", server.uri())).await
    }

    async fn get(downloads: &Downloads, address: &str) -> Result<String, DownloadError> {
        let mut bytes = Vec::new();
        let address = LogAddress::from(address.to_string());
        let on_bytes = |piece: &[u8]| bytes.extend_from_slice(piece);
        downloads.get(&address, on_bytes).await?;
        Ok(String::from_utf8(bytes).unwrap())
    }

    #[tokio::test]
    async fn downloads_a_log() {
        let downloads = Downloads::from_anywhere(5);

        let log = download(
            &downloads,
            ResponseTemplate::new(200).set_body_string("12345"),
        )
        .await;

        assert_eq!(log.unwrap(), "12345");
    }

    #[tokio::test]
    async fn says_what_is_wrong_with_the_answer() {
        let downloads = Downloads::from_anywhere(5);
        let answer = |status| download(&downloads, ResponseTemplate::new(status));

        assert!(matches!(answer(403).await, Err(DownloadError::Expired)));
        assert!(matches!(answer(404).await, Err(DownloadError::Missing)));
        assert!(matches!(
            answer(503).await,
            Err(DownloadError::Refused(503))
        ));
    }

    #[tokio::test]
    async fn does_not_follow_a_redirect() {
        let downloads = Downloads::from_anywhere(5);
        let elsewhere = MockServer::start().await;
        let redirect = ResponseTemplate::new(302).insert_header("location", elsewhere.uri());

        let log = download(&downloads, redirect).await;

        assert!(matches!(log, Err(DownloadError::Refused(302))));
        assert!(elsewhere.received_requests().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn stops_at_a_log_that_is_too_large_whether_or_not_the_server_says_so() {
        let downloads = Downloads::from_anywhere(5);
        let announced = ResponseTemplate::new(200).set_body_string("123456");
        let log = download(&downloads, announced).await;
        assert!(matches!(log, Err(DownloadError::TooLarge)));

        let chunked =
            "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n6\r\n123456\r\n0\r\n\r\n";
        let log = get(&downloads, &server_that_says(chunked).await).await;
        assert!(matches!(log, Err(DownloadError::TooLarge)));
    }

    #[tokio::test]
    async fn half_a_log_is_an_error_without_the_address() {
        let downloads = Downloads::from_anywhere(100);
        let half = "HTTP/1.1 200 OK\r\ncontent-length: 50\r\n\r\nhalf";

        let error = get(&downloads, &server_that_says(half).await)
            .await
            .unwrap_err();

        assert!(matches!(error, DownloadError::Failed(_)));
        for text in [error.to_string(), format!("{error:?}")] {
            assert!(
                !text.contains("horse") && !text.contains("127.0.0.1"),
                "{text}"
            );
        }
    }

    #[tokio::test]
    async fn a_server_that_is_not_there_is_an_error_without_the_address() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}/log?sig=horse", listener.local_addr().unwrap());
        drop(listener);

        let error = get(&Downloads::from_anywhere(5), &address)
            .await
            .unwrap_err();

        for text in [error.to_string(), format!("{error:?}")] {
            assert!(!text.contains("horse"), "{text}");
        }
    }

    #[tokio::test]
    async fn opens_no_address_that_is_not_githubs() {
        let server = MockServer::start().await;

        let log = get(&Downloads::default(), &server.uri()).await;

        assert!(matches!(log, Err(DownloadError::NotGithub)));
        assert!(server.received_requests().await.unwrap().is_empty());
    }

    /// The address of a server that answers one request with exactly this.
    async fn server_that_says(answer: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}/log?sig=horse", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let _ = stream.read(&mut [0; 1024]).await.unwrap();
            stream.write_all(answer.as_bytes()).await.unwrap();
        });
        address
    }
}
