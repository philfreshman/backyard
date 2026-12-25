//! Where GitHub keeps a log. Whoever has the address can read the log without a login while it is
//! valid, so it is treated like a password: it is only ever used, never shown, logged or saved.

use crate::redact;
use serde::{Deserialize, Deserializer};
use std::fmt;
use url::Url;

/// The servers that GitHub names for logs and other files of its jobs:
/// https://docs.github.com/en/actions/reference/runners/self-hosted-runners#accessible-domains-by-function
const LOG_DOMAINS: [&str; 2] = [".blob.core.windows.net", ".actions.githubusercontent.com"];

/// The part of an address that proves the right to read is at least this long. The others, such as
/// dates, aren't, and hiding them would hide the same dates in a log.
const SHORTEST_SIGNATURE: usize = 32;
/// How many such parts of one address are remembered. The app only remembers its most recent secrets,
/// so an address with very many of them could push out the others.
const MOST_SIGNATURES: usize = 5;

/// An address as the worker passed it on.
#[derive(Clone, PartialEq, Eq)]
pub struct LogAddress(String);

impl LogAddress {
    /// The address, if it is one that the app downloads from: on one of GitHub's servers for logs,
    /// and encrypted. A worker that isn't what it seems can't send the app anywhere else.
    pub fn trusted(&self) -> Option<Url> {
        let url = Url::parse(&self.0).ok()?;
        let host = url.host_str()?;
        let is_plain = url.username().is_empty() && url.password().is_none();
        let is_trusted = url.scheme() == "https"
            && url.port().is_none()
            && is_plain
            && LOG_DOMAINS.iter().any(|domain| host.ends_with(domain));
        is_trusted.then_some(url)
    }

    #[cfg(test)]
    pub(super) fn untrusted(&self) -> Option<Url> {
        Url::parse(&self.0).ok()
    }
}

impl From<String> for LogAddress {
    fn from(address: String) -> Self {
        if let Ok(url) = Url::parse(&address) {
            let values = url.query_pairs().map(|(_, value)| value);
            values
                .filter(|value| value.len() >= SHORTEST_SIGNATURE)
                .take(MOST_SIGNATURES)
                .for_each(|signature| redact::remember(&signature));
        }
        Self(address)
    }
}

impl<'de> Deserialize<'de> for LogAddress {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer).map(Self::from)
    }
}

impl fmt::Debug for LogAddress {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "LogAddress({})", redact::HIDDEN)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const REAL: &str = "https://productionresultssa14.blob.core.windows.net/actions-results/1/\
        job-logs.txt?se=2026-12-25T10%3A47%3A00Z&sig=";

    fn is_trusted(address: &str) -> bool {
        LogAddress::from(address.to_string()).trusted().is_some()
    }

    #[test]
    fn trusts_only_the_servers_of_github() {
        assert!(is_trusted(&format!("{REAL}x")));
        assert!(is_trusted(
            "https://results-receiver.actions.githubusercontent.com/log?x=1"
        ));
        assert!(is_trusted("https://a.blob.core.windows.net:443/log"));
        assert!(is_trusted("HTTPS://A.Blob.Core.Windows.NET/log"));
        for other in [
            "http://a.blob.core.windows.net/log",
            "https://a.blob.core.windows.net:8443/log",
            "https://me@a.blob.core.windows.net/log",
            "https://me:pin@a.blob.core.windows.net/log",
            "https://a.blob.core.windows.net.example.com/log",
            "https://ablob.core.windows.net/log",
            "https://blob.core.windows.net/log",
            "https://example.com/a.blob.core.windows.net",
            "https://example.com#.blob.core.windows.net",
            "https://example.com\\.blob.core.windows.net",
            "https://a.blob.core.windows.net@example.com/log",
            "https://a.blob.core.windows.net./log",
            "https://raw.githubusercontent.com/log",
            "https://127.0.0.1/log",
            "https://localhost/log",
            "file:///etc/hosts",
            "/log",
            "",
        ] {
            assert!(!is_trusted(other), "{other}");
        }
    }

    #[test]
    fn is_kept_out_of_every_text_as_soon_as_the_app_has_it() {
        let signature = "correct-horse/batteries+under-the-old/bridge=";
        let escaped = signature.replace('/', "%2F").replace('+', "%2B");
        let json = serde_json::json!(format!("{REAL}{escaped}")).to_string();

        let address: LogAddress = serde_json::from_str(&json).unwrap();

        assert_eq!(format!("{address:?}"), "LogAddress([hidden])");
        for text in [signature, &escaped] {
            let shown = redact::lines_without_known_secrets(&format!("got {text}"));
            assert!(!shown.contains("batteries"), "{shown}");
        }
    }

    #[test]
    fn does_not_let_one_address_push_out_all_other_secrets() {
        // The app also hides pieces of a secret, so they must not have any in common.
        let part = |number: usize| format!("harbour-{number}-").repeat(4);
        let parts: Vec<_> = (0..=MOST_SIGNATURES).map(part).collect();
        let _address = LogAddress::from(format!("{REAL}x&a={}", parts.join("&a=")));

        let is_hidden = |part: &String| redact::lines_without_known_secrets(part) != *part;
        assert!(parts[..MOST_SIGNATURES].iter().all(is_hidden));
        assert!(!is_hidden(&parts[MOST_SIGNATURES]));
    }

    #[test]
    fn leaves_the_dates_in_a_log_alone() {
        let _address = LogAddress::from(format!("{REAL}x"));
        let line = "backup-20261225T104700Z.tar 2026-12-25T10:47:00Z";

        assert_eq!(redact::lines_without_known_secrets(line), line);
    }
}
