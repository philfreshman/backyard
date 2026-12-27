//! The images that Settings lists: those that it offers from the start, so that a new user sees what
//! jobs can run in, and after them those that the user added ([`crate::image_check`]).
//!
//! `.github/workflows/catalogue-images.yml` runs a job in each of them, on Intel and on ARM. Run it
//! before a release (docs/releasing-app.md): the names stay the same, but what is behind them doesn't.

use crate::app_log;
use crate::engine::HEALTH_TIMEOUT;
use crate::image_download::DEFAULT_IMAGE_SIZE;
use crate::image_pulls::AppImages;
use crate::images::{short_name, ImageError, ImageStore, DEFAULT_IMAGE};
use bollard::Docker;
use serde::Serialize;
use std::collections::BTreeSet;
use std::time::Duration;

/// An engine that unpacks an image can be slow, but the window can't wait for ever.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(30);

/// The processor that an engine runs containers for. The same image has another size on each.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Processor {
    /// Also AMD.
    Intel,
    /// Also Apple silicon.
    Arm,
}

impl Processor {
    fn named(name: &str) -> Self {
        match name {
            "arm64" | "aarch64" => Self::Arm,
            _ => Self::Intel,
        }
    }

    /// The one this app was built for.
    pub fn of_this_machine() -> Self {
        Self::named(std::env::consts::ARCH)
    }

    /// An engine in a virtual machine can have another one than the machine.
    pub async fn of_engine(docker: &Docker) -> Self {
        let version = tokio::time::timeout(HEALTH_TIMEOUT, docker.version()).await;
        let version = version.ok().and_then(Result::ok);
        version
            .and_then(|version| version.arch)
            .map_or_else(Self::of_this_machine, |arch| Self::named(&arch))
    }
}

/// An image that the app offers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CatalogueImage {
    /// What it is for.
    pub title: &'static str,
    pub reference: &'static str,
    intel_size: u64,
    arm_size: u64,
}

impl CatalogueImage {
    /// About how many bytes the download has.
    pub fn download_size(&self, processor: Processor) -> u64 {
        match processor {
            Processor::Intel => self.intel_size,
            Processor::Arm => self.arm_size,
        }
    }
}

const fn image(
    title: &'static str,
    reference: &'static str,
    intel_size: u64,
    arm_size: u64,
) -> CatalogueImage {
    CatalogueImage {
        title,
        reference,
        intel_size,
        arm_size,
    }
}

/// The sizes are the sums of the compressed layers in the registries' manifests on 2026-12-25. They
/// change with every new version behind the same name, so the window only says "about".
pub const CATALOGUE: [CatalogueImage; 10] = [
    image(
        "General use",
        DEFAULT_IMAGE,
        DEFAULT_IMAGE_SIZE,
        567_700_000,
    ),
    image("Python", "python:3", 419_900_000, 408_600_000),
    image("Node.js", "node:lts", 446_800_000, 435_900_000),
    image("Go", "golang:1", 317_100_000, 309_300_000),
    image("Ruby", "ruby:4", 430_500_000, 419_900_000),
    image("PHP", "php:8-cli", 188_400_000, 180_100_000),
    image(
        "Java",
        "maven:3-eclipse-temurin-25",
        191_800_000,
        189_300_000,
    ),
    image("Rust", "rust:1", 604_800_000, 559_700_000),
    image(
        ".NET",
        "mcr.microsoft.com/dotnet/sdk:10.0",
        356_600_000,
        347_600_000,
    ),
    image(
        "Browser tests",
        "mcr.microsoft.com/playwright:v1.66.1-noble",
        997_600_000,
        972_900_000,
    ),
];

pub fn find(reference: &str) -> Option<&'static CatalogueImage> {
    let name = short_name(reference);
    CATALOGUE.iter().find(|image| image.reference == name)
}

/// The name of the image in the list, if it is there under any spelling. `added` are the images that
/// the user added.
pub fn listed_name(reference: &str, added: &[String]) -> Option<String> {
    let name = short_name(reference);
    (find(&name).is_some() || added.contains(&name)).then_some(name)
}

/// What the window shows of the list, apart from the downloads that are running.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogueView {
    pub images: Vec<CatalogueRow>,
    /// The engine that the images are on, if it says who it is.
    pub engine: Option<String>,
    /// Why nobody knows which images are there.
    pub problem: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogueRow {
    /// What it is for. `None` for an image that the user added, as nobody knows it.
    pub title: Option<&'static str>,
    pub reference: String,
    /// About how many bytes the download has. `None` for an image that the user added.
    pub download_size: Option<u64>,
    pub presence: Presence,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Presence {
    /// No engine answers.
    Unknown,
    Missing,
    /// The app downloaded it, and may remove it.
    Own,
    /// It is there, but not known to be the app's, so the app never removes it.
    Foreign,
}

/// The list as it is on the engine of `images`. `added` are the images that the user added.
pub async fn view(
    images: &AppImages<'_, impl ImageStore>,
    processor: Processor,
    added: &[String],
) -> Result<CatalogueView, ImageError> {
    let view = tokio::time::timeout(ANSWER_TIMEOUT, ask(images, processor, added)).await;
    view.unwrap_or_else(|_| {
        let seconds = ANSWER_TIMEOUT.as_secs();
        Err(ImageError::new(format!("no answer within {seconds} s")))
    })
}

async fn ask(
    images: &AppImages<'_, impl ImageStore>,
    processor: Processor,
    added: &[String],
) -> Result<CatalogueView, ImageError> {
    // Without the app's notes every image counts as the user's. If the engine is the trouble, the
    // questions below fail too.
    let own = images.own_images().await.unwrap_or_else(|error| {
        app_log::error(format_args!("could not tell whose the images are: {error}"));
        BTreeSet::new()
    });
    let own: BTreeSet<_> = own.iter().map(|reference| short_name(reference)).collect();
    let own = &own;
    let rows = rows(processor, added).map(|row| async move {
        let is_there = images.exists(&row.reference).await?;
        let presence = match (is_there, own.contains(&row.reference)) {
            (false, _) => Presence::Missing,
            (true, true) => Presence::Own,
            (true, false) => Presence::Foreign,
        };
        Ok::<_, ImageError>(CatalogueRow { presence, ..row })
    });
    Ok(CatalogueView {
        images: futures_util::future::try_join_all(rows).await?,
        engine: images.engine_id().map(|id| id.0),
        problem: None,
    })
}

/// The list while no engine answers.
pub fn view_without_engine(problem: String, added: &[String]) -> CatalogueView {
    CatalogueView {
        images: rows(Processor::of_this_machine(), added).collect(),
        engine: None,
        problem: Some(problem),
    }
}

/// The rows before anybody asked the engine.
fn rows(processor: Processor, added: &[String]) -> impl Iterator<Item = CatalogueRow> + '_ {
    let offered = CATALOGUE.iter().map(move |image| CatalogueRow {
        title: Some(image.title),
        reference: image.reference.to_string(),
        download_size: Some(image.download_size(processor)),
        presence: Presence::Unknown,
    });
    // A later version of the app can offer an image that the user has added before.
    let added = added.iter().filter(|name| find(name).is_none());
    offered.chain(added.map(|name| CatalogueRow {
        title: None,
        reference: name.clone(),
        download_size: None,
        presence: Presence::Unknown,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::images::is_valid_reference;

    #[test]
    fn has_ten_images_and_begins_with_the_default_one() {
        let references: BTreeSet<_> = CATALOGUE.iter().map(|image| image.reference).collect();

        assert_eq!(references.len(), 10);
        assert_eq!(CATALOGUE[0].reference, DEFAULT_IMAGE);
        for reference in references {
            assert!(is_valid_reference(reference), "{reference}");
            // The app compares images by this name.
            assert_eq!(short_name(reference), reference);
        }
    }

    #[test]
    fn has_a_size_for_each_kind_of_processor() {
        let rust = find("rust:1").unwrap();

        assert_eq!(rust.download_size(Processor::named("amd64")), 604_800_000);
        assert_eq!(rust.download_size(Processor::named("arm64")), 559_700_000);
        assert_eq!(rust.download_size(Processor::named("aarch64")), 559_700_000);
    }

    #[test]
    fn lists_every_image_while_no_engine_answers() {
        let view = view_without_engine("no container engine found".into(), &[]);

        assert_eq!(view.images.len(), 10);
        assert!(view
            .images
            .iter()
            .all(|image| image.presence == Presence::Unknown && image.download_size.unwrap() > 0));
    }

    #[test]
    fn lists_added_images_after_its_own_and_none_twice() {
        let added = ["octo/ci:1".to_string(), DEFAULT_IMAGE.to_string()];

        let images = view_without_engine("asleep".into(), &added).images;

        assert_eq!(images.len(), 11);
        assert_eq!(
            images[10],
            CatalogueRow {
                title: None,
                reference: "octo/ci:1".into(),
                download_size: None,
                presence: Presence::Unknown,
            }
        );
    }

    #[test]
    fn finds_a_listed_image_under_any_spelling() {
        let added = ["octo/ci:1".to_string()];
        let listed = |reference| listed_name(reference, &added);

        assert_eq!(
            listed("docker.io/library/python:3").as_deref(),
            Some("python:3")
        );
        assert_eq!(listed("docker.io/octo/ci:1").as_deref(), Some("octo/ci:1"));
        assert_eq!(listed("octo/ci:2"), None);
    }

    #[test]
    fn serializes_for_the_window() {
        let mut view = view_without_engine("asleep".into(), &["octo/ci:1".into()]);
        view.images.drain(1..CATALOGUE.len());
        view.images[0].download_size = Some(5);

        assert_eq!(
            serde_json::to_value(view).unwrap(),
            serde_json::json!({
                "images": [{
                    "title": "General use",
                    "reference": DEFAULT_IMAGE,
                    "downloadSize": 5,
                    "presence": "unknown"
                }, {
                    "title": null,
                    "reference": "octo/ci:1",
                    "downloadSize": null,
                    "presence": "unknown"
                }],
                "engine": null,
                "problem": "asleep"
            })
        );
    }
}
