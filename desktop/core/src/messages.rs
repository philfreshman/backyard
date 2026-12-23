//! The exact strings a device signs, as the worker checks them (docs/linking.md,
//! docs/device-connection.md).

/// Confirms a pending link.
pub fn link(nonce: &str) -> String {
    format!("backyard-ci:link:{nonce}")
}

/// Removes a link.
pub fn unlink(installation_id: u64, timestamp_ms: u64) -> String {
    format!("backyard-ci:unlink:{installation_id}:{timestamp_ms}")
}

/// Lists a linked installation's repositories.
pub fn repositories(installation_id: u64, timestamp_ms: u64) -> String {
    format!("backyard-ci:repositories:{installation_id}:{timestamp_ms}")
}

/// Reads the workflow files of one repository.
pub fn workflows(installation_id: u64, repository: &str, timestamp_ms: u64) -> String {
    format!("backyard-ci:workflows:{installation_id}:{repository}:{timestamp_ms}")
}

/// Answers the worker's WebSocket challenge.
pub fn connect(device_id: &str, nonce: &str) -> String {
    format!("backyard-ci:connect:{device_id}:{nonce}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn match_the_worker() {
        assert_eq!(link("n1"), "backyard-ci:link:n1");
        assert_eq!(
            unlink(555, 1_800_000_000_000),
            "backyard-ci:unlink:555:1800000000000"
        );
        assert_eq!(
            repositories(555, 1_800_000_000_000),
            "backyard-ci:repositories:555:1800000000000"
        );
        assert_eq!(
            workflows(555, "octo/one", 1_800_000_000_000),
            "backyard-ci:workflows:555:octo/one:1800000000000"
        );
        assert_eq!(connect("dev", "n2"), "backyard-ci:connect:dev:n2");
    }
}
