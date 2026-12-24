//! Starting an App installation and accepting the `backyard-ci://linked` deep link it ends with.
//!
//! The app only accepts a deep link whose `state` it generated itself; otherwise anyone could
//! send the user a setup URL for their own installation and run jobs on this device
//! (docs/linking.md).

use crate::redact;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::RngCore;
use std::collections::HashMap;
use url::Url;

/// How long a started installation may take before its deep link is refused.
pub const STATE_TTL_MS: u64 = 30 * 60_000;

/// What a valid deep link carries.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkCallback {
    pub nonce: String,
    pub installation_id: u64,
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum DeepLinkError {
    #[error("not a backyard-ci link")]
    NotALinkCallback,
    #[error("the link is missing {0}")]
    Missing(&'static str),
    #[error("this link wasn't started from this app")]
    UnknownState,
}

/// Installations this app started and is waiting for.
pub struct InstallFlow {
    app_slug: String,
    pending: HashMap<String, u64>,
}

impl InstallFlow {
    pub fn new(app_slug: impl Into<String>) -> Self {
        Self {
            app_slug: app_slug.into(),
            pending: HashMap::new(),
        }
    }

    /// Remembers a fresh `state` and returns the GitHub URL to install the App with it.
    pub fn start(&mut self, now_ms: u64) -> String {
        self.forget_expired(now_ms);
        let state = random_state();
        redact::remember(&state);
        self.pending.insert(state.clone(), now_ms + STATE_TTL_MS);
        let mut url = Url::parse("https://github.com/apps/").expect("valid base URL");
        url.path_segments_mut()
            .expect("base URL has a path")
            .pop_if_empty()
            .extend([self.app_slug.as_str(), "installations", "new"]);
        url.query_pairs_mut().append_pair("state", &state);
        url.into()
    }

    /// Accepts `backyard-ci://linked?nonce&installation_id&state` once, for a state from `start`.
    pub fn accept(&mut self, deep_link: &str, now_ms: u64) -> Result<LinkCallback, DeepLinkError> {
        self.forget_expired(now_ms);
        let url = Url::parse(deep_link).map_err(|_| DeepLinkError::NotALinkCallback)?;
        if url.scheme() != "backyard-ci" || url.host_str() != Some("linked") {
            return Err(DeepLinkError::NotALinkCallback);
        }
        let param = |name: &'static str| {
            url.query_pairs()
                .find(|(key, _)| key == name)
                .map(|(_, value)| value.into_owned())
                .filter(|value| !value.is_empty())
                .ok_or(DeepLinkError::Missing(name))
        };
        let state = param("state")?;
        let nonce = param("nonce")?;
        redact::remember(&nonce);
        let installation_id = param("installation_id")?
            .parse::<u64>()
            .ok()
            .filter(|id| *id > 0)
            .ok_or(DeepLinkError::Missing("installation_id"))?;
        if self.pending.remove(&state).is_none() {
            return Err(DeepLinkError::UnknownState);
        }
        Ok(LinkCallback {
            nonce,
            installation_id,
        })
    }

    fn forget_expired(&mut self, now_ms: u64) {
        self.pending.retain(|_, expires_at| *expires_at > now_ms);
    }
}

/// 32 random bytes, base64url (43 characters; the worker accepts up to 128).
fn random_state() -> String {
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: u64 = 1_800_000_000_000;

    fn state_of(install_url: &str) -> String {
        Url::parse(install_url)
            .unwrap()
            .query_pairs()
            .find(|(key, _)| key == "state")
            .unwrap()
            .1
            .into_owned()
    }

    fn deep_link(state: &str) -> String {
        format!("backyard-ci://linked?nonce=n1&installation_id=555&state={state}")
    }

    #[test]
    fn opens_the_app_install_page_with_a_random_state() {
        let mut flow = InstallFlow::new("backyard-ci");

        let url = flow.start(NOW);

        assert!(url.starts_with("https://github.com/apps/backyard-ci/installations/new?state="));
        let state = state_of(&url);
        assert_eq!(state.len(), 43);
        assert!(state
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
        assert_ne!(state, state_of(&flow.start(NOW)));
    }

    #[test]
    fn accepts_the_deep_link_for_a_state_it_started() {
        let mut flow = InstallFlow::new("backyard-ci");
        let state = state_of(&flow.start(NOW));

        let callback = flow.accept(&deep_link(&state), NOW + 60_000);

        assert_eq!(
            callback,
            Ok(LinkCallback {
                nonce: "n1".into(),
                installation_id: 555
            })
        );
    }

    #[test]
    fn the_codes_of_a_link_can_be_told_from_other_text() {
        let mut flow = InstallFlow::new("backyard-ci");
        let state = state_of(&flow.start(NOW));
        let link = format!("backyard-ci://linked?nonce=a+nonce&installation_id=5&state={state}");
        flow.accept(&link, NOW).unwrap();

        // A part of the state, which is random, so a few characters can stay at its end.
        let text = redact::without_secrets(&format!("no link for a nonce, {}", &state[..24]));
        assert!(text.starts_with("no link for [hidden], "), "{text}");
        assert!(!text.contains(&state[..12]), "{text}");
    }

    #[test]
    fn ignores_a_deep_link_it_did_not_start() {
        let mut flow = InstallFlow::new("backyard-ci");
        flow.start(NOW);

        assert_eq!(
            flow.accept(&deep_link("attacker-state"), NOW),
            Err(DeepLinkError::UnknownState)
        );
    }

    #[test]
    fn accepts_each_state_once() {
        let mut flow = InstallFlow::new("backyard-ci");
        let state = state_of(&flow.start(NOW));
        flow.accept(&deep_link(&state), NOW).unwrap();

        assert_eq!(
            flow.accept(&deep_link(&state), NOW),
            Err(DeepLinkError::UnknownState)
        );
    }

    #[test]
    fn forgets_a_state_after_its_ttl() {
        let mut flow = InstallFlow::new("backyard-ci");
        let state = state_of(&flow.start(NOW));

        assert_eq!(
            flow.accept(&deep_link(&state), NOW + STATE_TTL_MS),
            Err(DeepLinkError::UnknownState)
        );
    }

    #[test]
    fn keeps_the_state_when_the_link_is_malformed() {
        let mut flow = InstallFlow::new("backyard-ci");
        let state = state_of(&flow.start(NOW));

        assert_eq!(
            flow.accept(
                &format!("backyard-ci://linked?installation_id=555&state={state}"),
                NOW
            ),
            Err(DeepLinkError::Missing("nonce"))
        );
        assert!(flow.accept(&deep_link(&state), NOW).is_ok());
    }

    #[test]
    fn rejects_other_links() {
        let mut flow = InstallFlow::new("backyard-ci");

        for link in [
            "https://example.com/linked?nonce=n&installation_id=1&state=s",
            "backyard-ci://other?nonce=n&installation_id=1&state=s",
            "not a url",
        ] {
            assert_eq!(flow.accept(link, NOW), Err(DeepLinkError::NotALinkCallback));
        }
    }

    #[test]
    fn rejects_a_bad_installation_id() {
        let mut flow = InstallFlow::new("backyard-ci");
        let state = state_of(&flow.start(NOW));

        assert_eq!(
            flow.accept(
                &format!("backyard-ci://linked?nonce=n&installation_id=0&state={state}"),
                NOW
            ),
            Err(DeepLinkError::Missing("installation_id"))
        );
    }
}
