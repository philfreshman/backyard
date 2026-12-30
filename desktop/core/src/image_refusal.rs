//! Why a registry doesn't give the app an image, as far as anybody can tell, and what the user can
//! do about it. The same text is shown when an image is added, when a download fails and when a job
//! didn't start because of it.

use crate::images::{registry, ImageError};
use crate::registry_login::{LoginProblem, LoginTool};

/// What the error of a download says about the image itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// There is none for the processor that the engine runs containers for.
    WrongProcessor,
    /// The registry gives out no more for now. It often has a higher limit for those who log in.
    RateLimit,
    /// It isn't there, or it needs a login: registries don't tell which.
    NoAccess,
}

impl Refusal {
    /// `None` for an error that is about something else. Engines and registries have only texts for
    /// this, each its own.
    pub fn of(error: &ImageError) -> Option<Self> {
        const WRONG_PROCESSOR: &str = "no matching manifest";
        const RATE_LIMIT: [&str; 3] = [
            "toomanyrequests",
            "too many requests",
            "status code 429: error from registry",
        ];
        const NO_ACCESS: [&str; 12] = [
            "denied",
            "unauthorized",
            "authentication required",
            "no basic auth credentials",
            "invalid username/password",
            "manifest unknown",
            ": not found",
            // Docker's API passes on that a registry wants a login, whatever words the registry has for it.
            "status code 401: error from registry",
            "status code 403: error from registry",
            // Podman, where it leaves out what the registry said.
            "status code from registry 403",
            "unexpected http status: 403",
            "statuscode: 403",
        ];
        // The engine's own trouble with the disk or the socket.
        const NOT_ABOUT_THE_IMAGE: &str = "permission denied";

        let text = error.to_string().to_lowercase();
        let text = text.replace(NOT_ABOUT_THE_IMAGE, "");
        let has = |signs: &[&str]| signs.iter().any(|sign| text.contains(sign));
        // First, because Docker goes on with ": not found".
        if has(&[WRONG_PROCESSOR]) {
            return Some(Self::WrongProcessor);
        }
        if has(&RATE_LIMIT) {
            return Some(Self::RateLimit);
        }
        (has(&NO_ACCESS) || is_forbidden_by_registry(&text)).then_some(Self::NoAccess)
    }
}

/// How containerd passes on a 403, with the address in the middle. The end alone could also come
/// from a program between the app and the engine.
fn is_forbidden_by_registry(text: &str) -> bool {
    let answer = text.split_once("unexpected status from ");
    answer.is_some_and(|(_, request)| request.contains(": 403 forbidden"))
}

/// An image that the registry didn't give out. The text has nothing that a registry or a helper
/// said, because that could repeat the login.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum RefusedImage {
    #[error("{image} doesn't exist, or needs a login to {registry}. Run `{command}`.")]
    NoLogin {
        image: String,
        registry: String,
        command: String,
    },
    #[error("{image} can't be downloaded with your login to {registry}. The login is no longer valid or may not read this image, or the image doesn't exist. To log in again, run `{command}`.")]
    LoginRefused {
        image: String,
        registry: String,
        command: String,
    },
    #[error("{image} doesn't exist, or needs a login to {registry}, and Backyard couldn't get that login: {problem}.")]
    LoginUnreadable {
        image: String,
        registry: String,
        problem: LoginProblem,
    },
    #[error("{image} doesn't exist, or needs a login to {registry}. Backyard uses your login only for images that you chose: add it in Settings.")]
    NotChosen { image: String, registry: String },
    #[error("{image} doesn't exist, or needs a login to {registry}. The nightly update uses no login: choose Update in Settings.")]
    NoLoginAtNight { image: String, registry: String },
}

impl RefusedImage {
    pub fn no_login(image: &str, tool: LoginTool) -> Self {
        let registry = registry(image).to_string();
        Self::NoLogin {
            image: image.into(),
            command: tool.command(&registry),
            registry,
        }
    }

    pub fn login_refused(image: &str, tool: LoginTool) -> Self {
        let registry = registry(image).to_string();
        Self::LoginRefused {
            image: image.into(),
            command: tool.command(&registry),
            registry,
        }
    }

    pub fn login_unreadable(image: &str, problem: LoginProblem) -> Self {
        Self::LoginUnreadable {
            image: image.into(),
            registry: registry(image).into(),
            problem,
        }
    }

    pub fn not_chosen(image: &str) -> Self {
        Self::NotChosen {
            image: image.into(),
            registry: registry(image).into(),
        }
    }

    /// For an image that the user chose, so an update that they start themselves may use a login.
    pub fn no_login_at_night(image: &str) -> Self {
        Self::NoLoginAtNight {
            image: image.into(),
            registry: registry(image).into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// How Docker's API passes on what went wrong.
    fn answer(status_code: u16, message: &str) -> ImageError {
        let message = message.into();
        let answer = bollard::errors::Error::DockerResponseServerError {
            status_code,
            message,
        };
        answer.into()
    }

    #[test]
    fn knows_that_nobody_can_get_an_image_without_a_login() {
        for text in [
            "pull access denied for octo/ci, repository does not exist or may require 'docker login'",
            "error from registry: denied\ndenied",
            "unexpected status from HEAD request to https://quay.io/v2/octo/ci/manifests/1: 401 Unauthorized",
            "manifest unknown",
            "failed to resolve reference \"docker.io/octo/ci:1\": docker.io/octo/ci:1: not found",
            "Head \"https://registry.example.com/v2/ci/manifests/1\": no basic auth credentials",
            // Podman.
            "initializing source docker://registry.example.com/ci:1: reading manifest 1 in registry.example.com/ci: authentication required",
            "unable to retrieve auth token: invalid username/password: unauthorized",
        ] {
            let refusal = Refusal::of(&ImageError::new(text));
            assert_eq!(refusal, Some(Refusal::NoAccess), "{text}");
        }
        // GitHub's registry answers with 403 already when it is asked for a token. Podman, and older
        // versions of Docker with images in containerd, leave out what it said.
        for text in [
            "initializing source docker://ghcr.io/octo/ci:1: Requesting bearer token: invalid status code from registry 403 (Forbidden)",
            "initializing source docker://ghcr.io/octo/ci:1: Requesting bearer token: received unexpected HTTP status: 403 Forbidden",
            "reading manifest 1 in registry.example.com/ci: StatusCode: 403, \"<html>\"",
            "failed to resolve reference \"ghcr.io/octo/ci:1\": failed to authorize: failed to fetch anonymous token: unexpected status from GET request to https://ghcr.io/token?scope=repository%3Aocto%2Fci%3Apull&service=ghcr.io: 403 Forbidden",
        ] {
            assert_eq!(Refusal::of(&answer(500, text)), Some(Refusal::NoAccess), "{text}");
        }
        // The registries of GitLab, Google and Red Hat, each in its own words.
        for (status_code, message) in [
            (403, "error from registry: access forbidden"),
            (403, "error from registry: Unauthenticated request. Unauthenticated requests do not have permission"),
            (401, "error from registry: Please login to the Red Hat Registry using your Customer Portal credentials."),
        ] {
            let refusal = Refusal::of(&answer(status_code, message));
            assert_eq!(refusal, Some(Refusal::NoAccess), "{message}");
        }
    }

    #[test]
    fn knows_a_rate_limit_and_a_wrong_processor() {
        let of_docker =
            "error from registry: You have reached your unauthenticated pull rate limit";
        assert_eq!(
            Refusal::of(&answer(429, of_docker)),
            Some(Refusal::RateLimit)
        );
        for (text, expected) in [
            (
                "toomanyrequests: You have reached your unauthenticated pull rate limit",
                Refusal::RateLimit,
            ),
            (
                "reading manifest 1 in docker.io/octo/ci: received unexpected HTTP status: 429 Too Many Requests: access denied",
                Refusal::RateLimit,
            ),
            (
                "no matching manifest for linux/arm64/v8 in the manifest list entries: no match for platform in manifest: not found",
                Refusal::WrongProcessor,
            ),
        ] {
            assert_eq!(Refusal::of(&ImageError::new(text)), Some(expected), "{text}");
        }
    }

    #[test]
    fn other_trouble_says_nothing_about_the_image() {
        for (status_code, message) in [
            (500, "error from registry: try again later"),
            // The engine itself, and not the registry.
            (403, "authorization by plugin failed"),
            // A program between the app and the engine, which limits what the app may ask for.
            (403, "403 Forbidden"),
            (500, "failed to fetch anonymous token: unexpected status from GET request to https://ghcr.io/token: 503 Service Unavailable"),
        ] {
            assert_eq!(
                Refusal::of(&answer(status_code, message)),
                None,
                "{message}"
            );
        }
        for text in [
            "no space left on device",
            "failed to do request: Head \"https://registry-1.docker.io/v2/\": Bad Gateway",
            "mkdir /var/lib/docker/tmp: permission denied",
        ] {
            assert_eq!(Refusal::of(&ImageError::new(text)), None, "{text}");
        }
    }

    #[test]
    fn says_what_the_user_can_do() {
        let (on_github, on_docker_hub) = ("ghcr.io/octo/ci:1", "octo/ci:1");
        let problem = LoginProblem::HelperFailed("docker-credential-osxkeychain".into());
        for (refused, expected) in [
            (
                RefusedImage::no_login(on_github, LoginTool::Docker),
                "ghcr.io/octo/ci:1 doesn't exist, or needs a login to ghcr.io. Run `docker login ghcr.io`.",
            ),
            (
                RefusedImage::no_login(on_docker_hub, LoginTool::Podman),
                "octo/ci:1 doesn't exist, or needs a login to docker.io. Run `podman login docker.io`.",
            ),
            (
                RefusedImage::login_refused(on_github, LoginTool::Podman),
                "ghcr.io/octo/ci:1 can't be downloaded with your login to ghcr.io. The login is no longer valid or may not read this image, or the image doesn't exist. To log in again, run `podman login ghcr.io`.",
            ),
            (
                RefusedImage::login_unreadable(on_github, problem),
                "ghcr.io/octo/ci:1 doesn't exist, or needs a login to ghcr.io, and Backyard couldn't get that login: docker-credential-osxkeychain failed.",
            ),
            (
                RefusedImage::not_chosen(on_docker_hub),
                "octo/ci:1 doesn't exist, or needs a login to docker.io. Backyard uses your login only for images that you chose: add it in Settings.",
            ),
        ] {
            assert_eq!(refused.to_string(), expected);
        }
    }
}
