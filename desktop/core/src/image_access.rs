//! Downloads an image, or looks for a newer version of it, with the user's login to its registry, if
//! it takes one and may use it.
//!
//! Anybody who can change a workflow can name an image in it, so only the images that the user chose
//! in the app may use the login. Every request is tried without it first: for a public image, no
//! login is even read.

use crate::image_catalogue;
use crate::image_download::OnProgress;
use crate::image_refusal::{Refusal, RefusedImage};
use crate::image_updates::{ask_registry, ImageRegistry};
use crate::images::{full_name, short_name, short_names, ImageError, ImageStore};
use crate::redact;
use crate::registry_login::{RegistryLogin, RegistryLogins};
use std::collections::BTreeSet;

pub struct ImageAccess {
    logins: RegistryLogins,
    /// The images that may use a login, by their [`short_name`].
    chosen: BTreeSet<String>,
    /// At night, the chosen images get no login either, because nobody is there who asked for them.
    is_night: bool,
}

impl ImageAccess {
    /// No image may use a login of these yet.
    pub fn new(logins: RegistryLogins) -> Self {
        Self {
            logins,
            chosen: BTreeSet::new(),
            is_night: false,
        }
    }

    pub(crate) fn choose(&mut self, images: &BTreeSet<String>) {
        self.chosen = short_names(images);
    }

    pub(crate) fn use_no_login_at_night(&mut self) {
        self.is_night = true;
    }

    /// Dropping this also ends the helper that is asked for the login.
    pub(crate) async fn pull(
        &self,
        store: &impl ImageStore,
        reference: &str,
        on_progress: &OnProgress<'_>,
    ) -> Result<(), ImageError> {
        let Err(error) = store.pull(reference, None, on_progress).await else {
            return Ok(());
        };
        let login = self.login_after(error, reference).await?;
        let name = full_name(reference);
        let pulled = store.pull(&name, Some(&login), on_progress).await;
        pulled.map_err(|error| self.error_with_login(&error, reference))
    }

    /// The digest that the registry has for this name now. Downloads nothing.
    pub(crate) async fn registry_digest(
        &self,
        registry: &impl ImageRegistry,
        reference: &str,
    ) -> Result<String, ImageError> {
        let error = match ask_registry(registry, reference, None).await {
            Ok(digest) => return Ok(digest),
            Err(error) => error,
        };
        let login = self.login_after(error, reference).await?;
        let digest = ask_registry(registry, &full_name(reference), Some(&login)).await;
        digest.map_err(|error| self.error_with_login(&error, reference))
    }

    /// The login to try a request again with, which ended with this error without one.
    async fn login_after(
        &self,
        error: ImageError,
        reference: &str,
    ) -> Result<RegistryLogin, ImageError> {
        let is_chosen = self.chosen.contains(&short_name(reference));
        match Refusal::of(&error) {
            Some(Refusal::NoAccess) if is_chosen && self.is_night => {
                Err(RefusedImage::no_login_at_night(reference).into())
            }
            Some(refusal @ (Refusal::NoAccess | Refusal::RateLimit))
                if is_chosen && !self.is_night =>
            {
                match self.logins.find(reference).await {
                    Ok(Some(login)) => Ok(login),
                    // The limit goes away without a login, so its own text says more.
                    _ if refusal == Refusal::RateLimit => Err(error),
                    Ok(None) => Err(RefusedImage::no_login(reference, self.logins.tool()).into()),
                    Err(problem) => Err(RefusedImage::login_unreadable(reference, problem).into()),
                }
            }
            // The images of the catalogue are public, so there a login is not what is missing.
            Some(Refusal::NoAccess) if image_catalogue::find(reference).is_none() => {
                Err(RefusedImage::not_chosen(reference).into())
            }
            _ => Err(error),
        }
    }

    fn error_with_login(&self, error: &ImageError, reference: &str) -> ImageError {
        match Refusal::of(error) {
            Some(Refusal::NoAccess) => {
                RefusedImage::login_refused(reference, self.logins.tool()).into()
            }
            // The engine can repeat what it was asked with.
            _ => ImageError::new(redact::without_secrets(&error.to_string())),
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::images::{DockerImages, ImageContainer, Removal, DEFAULT_IMAGE};
    use crate::registry_login::fakes::{connect, Machine};
    use crate::registry_login::LoginTool;
    use base64::engine::general_purpose::URL_SAFE;
    use base64::Engine;
    use bollard::auth::DockerCredentials;
    use std::collections::{BTreeMap, VecDeque};
    use std::sync::Mutex;
    use wiremock::{Mock, MockServer, Request, ResponseTemplate};

    const PRIVATE: &str = "ghcr.io/octo/ci:1";
    const REFUSED: &str = "error from registry: denied\ndenied";
    const RATE_LIMIT: &str =
        "toomanyrequests: You have reached your unauthenticated pull rate limit";
    const NO_SPACE: &str = "no space left on device";
    const WORDS: &str = "lantern-orchard/biscuit";
    /// A helper that notes that it was asked, and has a login for `mira`.
    const HELPER: &str = r#"touch "$folder/asked"
echo '{"Username":"mira","Secret":"lantern-orchard/biscuit"}'
"#;

    /// Ends each download as the test says, and any other one well.
    #[derive(Default)]
    struct FakeEngine {
        errors: Mutex<VecDeque<String>>,
        /// The name and the user of each download.
        pulls: Mutex<Vec<(String, Option<String>)>>,
    }

    impl FakeEngine {
        fn fails_with(errors: &[&str]) -> Self {
            Self {
                errors: Mutex::new(errors.iter().map(ToString::to_string).collect()),
                ..Self::default()
            }
        }

        fn pulls(&self) -> Vec<(String, Option<String>)> {
            self.pulls.lock().unwrap().clone()
        }
    }

    impl ImageStore for FakeEngine {
        async fn id(&self, _: &str) -> Result<Option<String>, ImageError> {
            unreachable!("only a download is asked for")
        }

        async fn sizes(&self) -> Result<BTreeMap<String, u64>, ImageError> {
            unreachable!("only a download is asked for")
        }

        async fn pull(
            &self,
            reference: &str,
            login: Option<&RegistryLogin>,
            _: &OnProgress<'_>,
        ) -> Result<(), ImageError> {
            let user = login.and_then(|login| login.credentials().username);
            self.pulls.lock().unwrap().push((reference.into(), user));
            let error = self.errors.lock().unwrap().pop_front();
            error.map_or(Ok(()), |error| Err(ImageError::new(error)))
        }

        async fn remove(&self, _: &str) -> Result<Removal, ImageError> {
            unreachable!("only a download is asked for")
        }

        async fn containers_of(&self, _: &str) -> Result<Vec<ImageContainer>, ImageError> {
            unreachable!("only a download is asked for")
        }
    }

    fn without_login(name: &str) -> (String, Option<String>) {
        (name.into(), None)
    }

    fn with_login(name: &str) -> (String, Option<String>) {
        (name.into(), Some("mira".into()))
    }

    /// Downloads `reference` where only `chosen` may use the login.
    async fn pull(
        engine: &FakeEngine,
        machine: &Machine,
        chosen: &str,
        reference: &str,
    ) -> Result<(), String> {
        let mut access = ImageAccess::new(machine.logins());
        access.choose(&BTreeSet::from([chosen.to_string()]));
        let pulled = access.pull(engine, reference, &|_| {}).await;
        pulled.map_err(|error| error.to_string())
    }

    #[tokio::test]
    async fn a_public_image_never_reads_the_login() {
        let machine = Machine::with_helper(HELPER);
        let engine = FakeEngine::default();

        pull(&engine, &machine, PRIVATE, PRIVATE).await.unwrap();

        assert_eq!(engine.pulls(), [without_login(PRIVATE)]);
        assert!(!machine.path("asked").exists());
    }

    #[tokio::test]
    async fn a_refusal_and_a_rate_limit_each_cause_one_more_try() {
        for error in [REFUSED, RATE_LIMIT] {
            let machine = Machine::with_helper(HELPER);
            let engine = FakeEngine::fails_with(&[error]);

            pull(&engine, &machine, PRIVATE, PRIVATE).await.unwrap();

            let expected = [without_login(PRIVATE), with_login(PRIVATE)];
            assert_eq!(engine.pulls(), expected, "{error}");
        }
    }

    #[tokio::test]
    async fn the_login_goes_with_the_whole_name_of_the_image() {
        let machine = Machine::with_helper(HELPER);
        let engine = FakeEngine::fails_with(&[REFUSED]);

        // Chosen under another spelling of the same name.
        let chosen = "docker.io/octo/ci:1";
        pull(&engine, &machine, chosen, "octo/ci:1").await.unwrap();

        // Podman could look for the short name on another registry.
        let expected = [without_login("octo/ci:1"), with_login(chosen)];
        assert_eq!(engine.pulls(), expected);
    }

    /// What an engine is told about the login.
    fn credentials(request: &Request) -> DockerCredentials {
        let header = request.headers.get("X-Registry-Auth");
        let header = header.expect("Podman uses its own logins if there is no header");
        serde_json::from_slice(&URL_SAFE.decode(header).unwrap()).unwrap()
    }

    /// It refuses the first request, and answers the others with `body`.
    async fn engine_that_refuses_once(body: serde_json::Value) -> MockServer {
        let engine = MockServer::start().await;
        let refuses = serde_json::json!({ "message": REFUSED });
        Mock::given(wiremock::matchers::any())
            .respond_with(ResponseTemplate::new(403).set_body_json(refuses))
            .up_to_n_times(1)
            .mount(&engine)
            .await;
        Mock::given(wiremock::matchers::any())
            .respond_with(ResponseTemplate::new(200).set_body_json(body))
            .mount(&engine)
            .await;
        engine
    }

    fn access_to_private(machine: &Machine) -> ImageAccess {
        let mut access = ImageAccess::new(machine.logins());
        access.choose(&BTreeSet::from([PRIVATE.to_string()]));
        access
    }

    async fn got_an_empty_login_and_then_the_real_one(engine: &MockServer) {
        let requests = engine.received_requests().await.unwrap();
        let sent: Vec<_> = requests.iter().map(credentials).collect();
        let login = DockerCredentials {
            username: Some("mira".into()),
            password: Some(WORDS.into()),
            serveraddress: Some("ghcr.io".into()),
            ..Default::default()
        };
        assert_eq!(sent, [DockerCredentials::default(), login]);
    }

    #[tokio::test]
    async fn the_engine_gets_an_empty_login_first_and_then_the_real_one() {
        let machine = Machine::with_helper(HELPER);
        let access = access_to_private(&machine);

        let engine = engine_that_refuses_once(serde_json::json!({})).await;
        let images = DockerImages::new(connect(&engine));
        access.pull(&images, PRIVATE, &|_| {}).await.unwrap();
        got_an_empty_login_and_then_the_real_one(&engine).await;

        let about = serde_json::json!({
            "Descriptor": { "digest": "sha256:new" },
            "Platforms": []
        });
        let engine = engine_that_refuses_once(about).await;
        let images = DockerImages::new(connect(&engine));
        let digest = access.registry_digest(&images, PRIVATE).await;
        assert_eq!(digest.unwrap(), "sha256:new");
        got_an_empty_login_and_then_the_real_one(&engine).await;
    }

    #[tokio::test]
    async fn a_lookup_uses_the_login_only_for_a_chosen_image() {
        let machine = Machine::with_helper(HELPER);
        let engine = engine_that_refuses_once(serde_json::json!({})).await;
        let images = DockerImages::new(connect(&engine));
        let access = access_to_private(&machine);

        let digest = access.registry_digest(&images, "ghcr.io/octo/ci:2").await;

        assert!(digest.is_err());
        assert_eq!(engine.received_requests().await.unwrap().len(), 1);
        assert!(!machine.path("asked").exists());
    }

    #[tokio::test]
    async fn a_chosen_image_gets_no_login_at_night() {
        let needs_a_click = "ghcr.io/octo/ci:1 doesn't exist, or needs a login to ghcr.io. The nightly update uses no login: choose Update in Settings.";
        for (refusal, expected) in [(REFUSED, needs_a_click), (RATE_LIMIT, RATE_LIMIT)] {
            let machine = Machine::with_helper(HELPER);
            let engine = FakeEngine::fails_with(&[refusal]);
            let mut access = access_to_private(&machine);
            access.use_no_login_at_night();

            let error = access.pull(&engine, PRIVATE, &|_| {}).await.unwrap_err();

            assert_eq!(error.to_string(), expected);
            assert_eq!(engine.pulls(), [without_login(PRIVATE)]);
            assert!(!machine.path("asked").exists());
        }
    }

    #[tokio::test]
    async fn an_image_that_was_not_chosen_gets_no_login() {
        for (reference, registry) in [
            ("ghcr.io/octo/ci:2", "ghcr.io"),
            ("ghcr.io/octo/other:1", "ghcr.io"),
            ("octo/ci:1", "docker.io"),
        ] {
            let machine = Machine::with_helper(HELPER);
            let engine = FakeEngine::fails_with(&[REFUSED]);

            let error = pull(&engine, &machine, PRIVATE, reference).await;

            let expected = format!("{reference} doesn't exist, or needs a login to {registry}. Backyard uses your login only for images that you chose: add it in Settings.");
            assert_eq!(error, Err(expected));
            assert_eq!(engine.pulls(), [without_login(reference)]);
            assert!(!machine.path("asked").exists());
        }
    }

    #[tokio::test]
    async fn keeps_the_text_of_the_engine_where_a_login_does_not_help() {
        let wrong_processor = "no matching manifest for linux/arm64: not found";
        for (reference, error) in [
            (PRIVATE, NO_SPACE),
            (PRIVATE, wrong_processor),
            // Not chosen.
            ("octo/ci:1", RATE_LIMIT),
            // Public, and not chosen either.
            (DEFAULT_IMAGE, REFUSED),
        ] {
            let machine = Machine::with_helper(HELPER);
            let engine = FakeEngine::fails_with(&[error]);

            let pulled = pull(&engine, &machine, PRIVATE, reference).await;

            assert_eq!(pulled, Err(error.into()), "{reference}");
            assert_eq!(engine.pulls().len(), 1, "{reference}: {error}");
        }
    }

    #[tokio::test]
    async fn says_which_registry_needs_a_login() {
        for (tool, command) in [
            (LoginTool::Docker, "docker login ghcr.io"),
            (LoginTool::Podman, "podman login ghcr.io"),
        ] {
            let machine = Machine::with(tool);
            let engine = FakeEngine::fails_with(&[REFUSED]);
            let error = pull(&engine, &machine, PRIVATE, PRIVATE).await;
            let expected =
                format!("{PRIVATE} doesn't exist, or needs a login to ghcr.io. Run `{command}`.");
            assert_eq!(error, Err(expected));

            let engine = FakeEngine::fails_with(&[RATE_LIMIT]);
            let error = pull(&engine, &machine, PRIVATE, PRIVATE).await;
            assert_eq!(error, Err(RATE_LIMIT.into()));
        }
    }

    #[tokio::test]
    async fn says_that_the_login_could_not_be_read() {
        let machine = Machine::with_helper("exit 1");
        let engine = FakeEngine::fails_with(&[REFUSED, RATE_LIMIT]);

        let error = pull(&engine, &machine, PRIVATE, PRIVATE).await.unwrap_err();

        assert!(error.contains("couldn't get that login: docker-credential-"));
        // The limit is the better reason then.
        let error = pull(&engine, &machine, PRIVATE, PRIVATE).await;
        assert_eq!(error, Err(RATE_LIMIT.into()));
    }

    #[tokio::test]
    async fn says_that_the_login_was_refused() {
        let machine = Machine::with_helper(HELPER);
        let engine = FakeEngine::fails_with(&[REFUSED, "unauthorized: bad credentials"]);

        let error = pull(&engine, &machine, PRIVATE, PRIVATE).await.unwrap_err();

        assert!(error.contains("can't be downloaded with your login to ghcr.io"));
        assert_eq!(engine.pulls().len(), 2);
    }

    #[tokio::test]
    async fn an_engine_cannot_repeat_the_login() {
        let machine = Machine::with_helper(HELPER);
        let engine = FakeEngine::fails_with(&[REFUSED, &format!("bad header: mira {WORDS}")]);

        let error = pull(&engine, &machine, PRIVATE, PRIVATE).await;

        assert_eq!(error, Err("bad header: mira [hidden]".into()));
    }
}
