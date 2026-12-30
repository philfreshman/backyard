//! Which of the app's images have a newer version in their registry.
//!
//! The engine asks the registry which version a name stands for, and downloads nothing for that. A
//! version is known by its digest, a hash of its content. The answers are kept for some hours,
//! because a registry can count such a question as a download.
//!
//! [`AppImages::update`] downloads the newer version.

use crate::app_log;
use crate::image_pulls::{AppImages, ImageOnEngine, PulledFor};
use crate::images::{is_one_version, is_same_image, short_name, ImageError, ImageStore};
use crate::registry_login::RegistryLogin;
use serde::Serialize;
use std::collections::HashMap;
use std::future::Future;
use std::sync::Mutex;
use std::time::Duration;

const KEEP_ANSWER: Duration = Duration::from_secs(6 * 60 * 60);
/// Short, so that somebody who fixes what was wrong soon sees it.
const KEEP_FAILURE: Duration = Duration::from_secs(10 * 60);
/// For the engine and the registry together.
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(20);

/// An engine that can tell which version of an image its registry has.
pub trait ImageRegistry: Send + Sync {
    /// The digests of the image on disk, as `name@sha256:…`.
    fn local_digests(
        &self,
        reference: &str,
    ) -> impl Future<Output = Result<Vec<String>, ImageError>> + Send;
    /// The digest that the registry has for this name now, as `sha256:…`. Without a `login`, the
    /// image has to be one that everybody can get.
    fn registry_digest(
        &self,
        reference: &str,
        login: Option<&RegistryLogin>,
    ) -> impl Future<Output = Result<String, ImageError>> + Send;
}

pub(crate) async fn ask_registry(
    registry: &impl ImageRegistry,
    reference: &str,
    login: Option<&RegistryLogin>,
) -> Result<String, ImageError> {
    let answer = registry.registry_digest(reference, login);
    let answer = tokio::time::timeout(LOOKUP_TIMEOUT, answer).await;
    answer.unwrap_or_else(|_| Err(ImageError::new("the registry took too long")))
}

/// What the window shows about an image that the app downloaded.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ImageUpdate {
    /// The ID of the version on disk.
    pub id: String,
    /// The [`short_name`], as in the catalogue.
    pub reference: String,
    pub state: UpdateState,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdateState {
    Current,
    Available,
    /// Nobody could tell. Some engines can't look into a registry at all.
    Unknown,
}

impl<S: ImageStore + ImageRegistry> AppImages<'_, S> {
    /// How the app's own images compare to their registry at `now`, in ms since 1970. One that was
    /// downloaded by its digest is left out, because it never changes.
    pub async fn updates(&self, now: u64) -> Result<Vec<ImageUpdate>, ImageError> {
        let own = self.own_ids().await?;
        let can_change = own
            .iter()
            .filter(|(reference, _)| !is_one_version(reference));
        let updates = can_change.map(|(reference, id)| async move {
            ImageUpdate {
                id: id.clone(),
                reference: short_name(reference),
                state: self.update_state(reference, now).await,
            }
        });
        Ok(futures_util::future::join_all(updates).await)
    }

    /// Updates the app's image with this ID, under every name for which the registry has a newer
    /// version. `false` if there was nothing to update.
    pub async fn update_image(&self, id: &str, now: u64) -> Result<bool, ImageError> {
        let mut is_updated = false;
        for (reference, own_id) in self.own_ids().await? {
            if is_same_image(&own_id, id) {
                is_updated |= self.update_if_outdated(&reference, now).await?;
            }
        }
        Ok(is_updated)
    }

    /// Updates one of the app's own images. `false` if there was nothing to update.
    pub(crate) async fn update_if_outdated(
        &self,
        reference: &str,
        now: u64,
    ) -> Result<bool, ImageError> {
        let can_change = !is_one_version(reference);
        if can_change && self.update_state(reference, now).await == UpdateState::Available {
            return self.update(reference).await;
        }
        Ok(false)
    }

    async fn update_state(&self, reference: &str, now: u64) -> UpdateState {
        let Some(newest) = self.newest_digest(reference, now).await else {
            return UpdateState::Unknown;
        };
        // Asked last: an update can end while the registry answers.
        let local = self.store.local_digests(reference).await;
        let local = local.unwrap_or_default();
        let is_newest = |name: &String| name.ends_with(&format!("@{newest}"));
        match local.iter().any(is_newest) {
            true => UpdateState::Current,
            false if local.is_empty() => UpdateState::Unknown,
            false => UpdateState::Available,
        }
    }

    /// The digest that the registry has, as far as that is known.
    async fn newest_digest(&self, reference: &str, now: u64) -> Option<String> {
        let image = self.image(reference);
        let lookups = &self.pulls.lookups;
        if let Some(answer) = lookups.recent(&image, now) {
            return answer;
        }
        let forgotten = lookups.forgotten();
        let digest = self.access.registry_digest(&self.store, reference).await;
        let digest = digest.inspect_err(|error| {
            app_log::error(format_args!(
                "could not check {reference} for updates: {error}"
            ));
        });
        let digest = digest.ok();
        // At night no login is used, so with one there can still be an answer.
        if digest.is_some() || self.pulled_for != PulledFor::Night {
            lookups.keep(image, digest.clone(), now, forgotten);
        }
        digest
    }
}

/// What the registries said lately. Kept in memory only.
#[derive(Default)]
pub(crate) struct Lookups(Mutex<Answers>);

#[derive(Default)]
struct Answers {
    by_image: HashMap<ImageOnEngine, Answer>,
    /// How often something was forgotten.
    forgotten: u64,
}

struct Answer {
    /// In ms since 1970, and not a clock of the process: that one can stop while the Mac sleeps.
    at: u64,
    /// `None` if nobody could tell.
    digest: Option<String>,
}

impl Answer {
    fn is_recent(&self, now: u64) -> bool {
        let keep = if self.digest.is_some() {
            KEEP_ANSWER
        } else {
            KEEP_FAILURE
        };
        // Somebody can set the clock back.
        let age = now.checked_sub(self.at).map(Duration::from_millis);
        age.is_some_and(|age| age < keep)
    }
}

impl Lookups {
    fn recent(&self, image: &ImageOnEngine, now: u64) -> Option<Option<String>> {
        let answers = self.0.lock().unwrap();
        let answer = answers.by_image.get(image)?;
        answer.is_recent(now).then(|| answer.digest.clone())
    }

    fn forgotten(&self) -> u64 {
        self.0.lock().unwrap().forgotten
    }

    /// Doesn't keep an answer if something was forgotten since `forgotten` was read. It can be older
    /// than the version that was downloaded meanwhile.
    fn keep(&self, image: ImageOnEngine, digest: Option<String>, now: u64, forgotten: u64) {
        let mut answers = self.0.lock().unwrap();
        if answers.forgotten != forgotten {
            return;
        }
        answers.by_image.retain(|_, answer| answer.is_recent(now));
        answers.by_image.insert(image, Answer { at: now, digest });
    }

    /// The image was downloaded just now, which an older answer doesn't know about.
    pub(crate) fn forget(&self, image: &ImageOnEngine) {
        let mut answers = self.0.lock().unwrap();
        answers.by_image.remove(image);
        answers.forgotten += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::EngineId;
    use crate::image_access::ImageAccess;
    use crate::image_catalogue::Processor;
    use crate::image_download::OnProgress;
    use crate::image_pulls::ImagePulls;
    use crate::images::{ImageContainer, PulledImagesFile, Removal};
    use crate::registry_login::fakes::no_logins;
    use std::collections::BTreeMap;

    const PYTHON: &str = "python:3";
    const PYTHON_BY_DIGEST: &str = "python@sha256:old";
    const OLD: &str = "sha256:old";
    const NEW: &str = "sha256:new";
    const HOUR: u64 = 60 * 60 * 1000;
    const MINUTE: u64 = 60 * 1000;
    /// Any time.
    const NOW: u64 = 1_000 * HOUR;

    /// Has every image in one version.
    #[derive(Default)]
    struct FakeEngine {
        local_digests: Vec<String>,
        /// What the registry has. `None` if it never answers.
        on_registry: Mutex<Option<Result<&'static str, &'static str>>>,
        asked: Mutex<Vec<String>>,
        downloaded: Mutex<Vec<String>>,
        /// Told once the registry is asked.
        on_question: Option<Box<dyn Fn() + Send + Sync>>,
    }

    impl ImageRegistry for FakeEngine {
        async fn local_digests(&self, _: &str) -> Result<Vec<String>, ImageError> {
            Ok(self.local_digests.clone())
        }

        async fn registry_digest(
            &self,
            reference: &str,
            _: Option<&RegistryLogin>,
        ) -> Result<String, ImageError> {
            self.asked.lock().unwrap().push(reference.into());
            if let Some(on_question) = &self.on_question {
                on_question();
            }
            let answer = *self.on_registry.lock().unwrap();
            match answer {
                Some(answer) => answer.map(String::from).map_err(ImageError::new),
                None => std::future::pending().await,
            }
        }
    }

    impl ImageStore for FakeEngine {
        async fn pull(
            &self,
            reference: &str,
            _: Option<&RegistryLogin>,
            _: &OnProgress<'_>,
        ) -> Result<(), ImageError> {
            self.downloaded.lock().unwrap().push(reference.into());
            Ok(())
        }

        async fn sizes(&self) -> Result<BTreeMap<String, u64>, ImageError> {
            Ok(BTreeMap::new())
        }

        async fn id(&self, _: &str) -> Result<Option<String>, ImageError> {
            Ok(Some("sha256:id".into()))
        }

        async fn remove(&self, _: &str) -> Result<Removal, ImageError> {
            unreachable!("nothing is removed")
        }

        async fn containers_of(&self, _: &str) -> Result<Vec<ImageContainer>, ImageError> {
            unreachable!("nothing is removed")
        }
    }

    /// An app that downloaded some images in the version [`OLD`].
    struct App {
        images: AppImages<'static, FakeEngine>,
        _folder: tempfile::TempDir,
    }

    impl App {
        fn with_images(references: &[&str]) -> Self {
            let folder = tempfile::tempdir().unwrap();
            let notes = folder.path().join("images.json");
            let own = PulledImagesFile::new(&notes);
            let engine = EngineId("orbstack".into());
            for reference in references {
                own.record(&engine, reference, "sha256:id").unwrap();
            }
            let pulls = Box::leak(Box::new(ImagePulls::new(own, |_| {})));
            let store = FakeEngine {
                local_digests: vec![format!("python@{OLD}")],
                ..Default::default()
            };
            Self {
                images: AppImages {
                    store,
                    pulls,
                    engine: Ok(engine),
                    processor: Processor::Arm,
                    pulled_for: PulledFor::User,
                    access: ImageAccess::new(no_logins()),
                },
                _folder: folder,
            }
        }

        fn registry_says(self, answer: Result<&'static str, &'static str>) -> Self {
            *self.images.store.on_registry.lock().unwrap() = Some(answer);
            self
        }

        async fn state_at(&self, now: u64) -> UpdateState {
            let updates = self.images.updates(now).await.unwrap();
            assert_eq!(updates.len(), 1);
            assert_eq!(updates[0].reference, PYTHON);
            updates[0].state
        }

        fn downloaded(&self) -> Vec<String> {
            self.images.store.downloaded.lock().unwrap().clone()
        }

        fn questions(&self) -> usize {
            self.images.store.asked.lock().unwrap().len()
        }
    }

    #[tokio::test]
    async fn an_image_is_outdated_if_the_registry_has_another_version() {
        for (on_registry, expected) in [
            (Ok(OLD), UpdateState::Current),
            (Ok(NEW), UpdateState::Available),
            // A private image, for example.
            (Err("denied"), UpdateState::Unknown),
            (Err("this engine can't"), UpdateState::Unknown),
        ] {
            let app = App::with_images(&["docker.io/library/python:3"]).registry_says(on_registry);

            assert_eq!(app.state_at(NOW).await, expected, "{on_registry:?}");
            assert!(app.downloaded().is_empty());
        }
    }

    #[tokio::test]
    async fn nobody_can_tell_for_an_image_without_a_digest() {
        let mut app = App::with_images(&[PYTHON]).registry_says(Ok(NEW));
        app.images.store.local_digests.clear();

        assert_eq!(app.state_at(NOW).await, UpdateState::Unknown);
    }

    #[tokio::test(start_paused = true)]
    async fn does_not_wait_for_ever_for_a_registry() {
        let app = App::with_images(&[PYTHON]);

        assert_eq!(app.state_at(NOW).await, UpdateState::Unknown);
    }

    #[tokio::test]
    async fn asks_nothing_about_images_of_the_user_and_those_that_never_change() {
        for own in [&[][..], &[PYTHON_BY_DIGEST]] {
            let app = App::with_images(own).registry_says(Ok(NEW));

            assert_eq!(app.images.updates(NOW).await.unwrap(), []);
            assert_eq!(app.questions(), 0);
        }
    }

    #[tokio::test]
    async fn asks_the_registry_again_only_after_some_hours() {
        let app = App::with_images(&[PYTHON]).registry_says(Ok(NEW));
        app.state_at(NOW).await;

        assert_eq!(app.state_at(NOW + 5 * HOUR).await, UpdateState::Available);
        assert_eq!(app.questions(), 1);

        let app = app.registry_says(Ok(OLD));
        assert_eq!(app.state_at(NOW + 6 * HOUR).await, UpdateState::Current);
        assert_eq!(app.questions(), 2);
    }

    #[tokio::test]
    async fn asks_again_sooner_if_nobody_could_tell() {
        let app = App::with_images(&[PYTHON]).registry_says(Err("no route to host"));
        app.state_at(NOW).await;

        let app = app.registry_says(Ok(NEW));
        let soon = NOW + 9 * MINUTE;
        assert_eq!(app.state_at(soon).await, UpdateState::Unknown);
        let later = NOW + 10 * MINUTE;
        assert_eq!(app.state_at(later).await, UpdateState::Available);
    }

    #[tokio::test]
    async fn a_question_at_night_that_failed_without_a_login_does_not_count_by_day() {
        let mut app = App::with_images(&[PYTHON]).registry_says(Err("denied"));
        app.images.pulled_for = PulledFor::Night;
        assert_eq!(app.state_at(NOW).await, UpdateState::Unknown);

        let mut app = app.registry_says(Ok(NEW));
        app.images.pulled_for = PulledFor::User;

        assert_eq!(app.state_at(NOW).await, UpdateState::Available);
    }

    #[tokio::test]
    async fn an_answer_from_the_future_does_not_count() {
        let app = App::with_images(&[PYTHON]).registry_says(Ok(NEW));
        app.state_at(NOW).await;

        app.state_at(NOW - 1).await;

        assert_eq!(app.questions(), 2);
    }

    #[tokio::test]
    async fn keeps_no_answer_that_is_older_than_a_download() {
        let mut app = App::with_images(&[PYTHON]).registry_says(Ok(NEW));
        let pulls = app.images.pulls;
        let image = app.images.image(PYTHON);
        app.images.store.on_question = Some(Box::new(move || pulls.lookups.forget(&image)));

        app.state_at(NOW).await;
        app.state_at(NOW).await;

        assert_eq!(app.questions(), 2);
    }

    #[tokio::test]
    async fn an_update_to_a_version_that_came_after_the_check_leaves_no_mark() {
        const NEWEST: &str = "sha256:newest";
        let app = App::with_images(&[PYTHON]).registry_says(Ok(NEW));
        assert_eq!(app.state_at(NOW).await, UpdateState::Available);

        let mut app = app.registry_says(Ok(NEWEST));
        assert!(app.images.update(PYTHON).await.unwrap());
        app.images.store.local_digests = vec![format!("python@{NEWEST}")];

        assert_eq!(app.state_at(NOW).await, UpdateState::Current);
    }

    #[tokio::test]
    async fn updates_an_image_under_its_outdated_names() {
        const CURRENT: &str = "python:3.14";
        let app = App::with_images(&[PYTHON, CURRENT, PYTHON_BY_DIGEST]).registry_says(Ok(NEW));
        let lookups = &app.images.pulls.lookups;
        lookups.keep(app.images.image(CURRENT), Some(OLD.into()), NOW, 0);

        let updated = app.images.update_image("sha256:other", NOW).await;
        assert!(!updated.unwrap());
        assert!(app.downloaded().is_empty());

        // Podman has no kind of hash in front.
        assert!(app.images.update_image("id", NOW).await.unwrap());
        assert_eq!(app.downloaded(), [PYTHON]);
    }

    #[test]
    fn serializes_for_the_window() {
        let update = ImageUpdate {
            id: "sha256:id".into(),
            reference: PYTHON.into(),
            state: UpdateState::Available,
        };

        assert_eq!(
            serde_json::to_value(update).unwrap(),
            serde_json::json!({ "id": "sha256:id", "reference": PYTHON, "state": "available" })
        );
    }
}
