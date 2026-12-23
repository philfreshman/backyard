//! Which releases are an update for this app.

use semver::Version;

/// Whether `release` is offered to an app of version `current`: only something newer, and a test
/// version (`1.2.0-beta.1`) only to someone who already uses one.
pub fn is_update(current: &Version, release: &Version) -> bool {
    let newer = release.cmp_precedence(current).is_gt();
    newer && (release.pre.is_empty() || !current.pre.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn offered(current: &str, release: &str) -> bool {
        is_update(&current.parse().unwrap(), &release.parse().unwrap())
    }

    #[test]
    fn offers_only_newer_versions() {
        assert!(offered("0.9.0", "0.10.0"));
        assert!(!offered("0.10.0", "0.10.0"));
        assert!(!offered("0.10.0", "0.9.9"));
        // The part after the plus says nothing about which version is newer.
        assert!(!offered("0.10.0", "0.10.0+rebuilt"));
    }

    #[test]
    fn offers_test_versions_only_to_those_who_use_one() {
        assert!(!offered("0.1.0", "0.2.0-beta.1"));
        assert!(offered("0.2.0-beta.1", "0.2.0-beta.2"));
        assert!(offered("0.2.0-beta.2", "0.2.0"));
        assert!(!offered("0.2.0", "0.2.0-beta.3"));
    }
}
