//! What the images and caches take up on an engine, and which of them go so that they stay below a
//! maximum.

use crate::cache::CacheKind;
use serde::{Deserialize, Serialize};

/// Something that Backyard may remove.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub key: ItemKey,
    pub content: Content,
    /// Bytes. An image counts in full, also the layers that it shares with others.
    pub size: u64,
    /// The last start of a job with it, or else when the app first saw it, in ms since 1970. `None` for the
    /// old version of an image: no job asks for it again, so it goes before everything else.
    #[serde(skip)]
    pub unused_since: Option<u64>,
    pub stays: Option<Stays>,
}

/// Tells the items of an engine apart.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(tag = "kind", content = "name", rename_all = "camelCase")]
pub enum ItemKey {
    /// The ID of the image.
    Image(String),
    /// The name of the volume.
    Cache(String),
}

/// What an item is, for the window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Content {
    /// By each name that the app has for it.
    Image { names: Vec<String> },
    /// What an update replaced, by the name that it had.
    OldImage { name: String },
    Cache {
        repository: String,
        cache: CacheKind,
    },
    /// The versions of the runner.
    Runners,
}

/// Why an item stays although it is its turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "why", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Stays {
    UsedByJob,
    /// A run was approved, or the image is being checked.
    NeededSoon,
    Downloading,
    UsedByContainer {
        /// Its name on the engine, which doesn't say it for a cache.
        container: Option<String>,
    },
    /// It has another name, or another image is built on it.
    KeptByEngine,
    Failed,
}

/// What happens with a maximum.
#[derive(Debug, PartialEq, Eq)]
pub struct Choice<'a> {
    /// The size of all items.
    pub used: u64,
    /// In this order.
    pub goes: Vec<&'a Item>,
    /// What goes as soon as there is too much, if nothing goes now.
    pub first_in_line: Option<&'a Item>,
    /// The size of all items that don't go. Over the maximum if too much has to stay.
    pub left: u64,
}

/// Lets go of what was unused the longest, until the rest takes up `maximum` at most.
pub fn choose(items: &[Item], maximum: u64) -> Choice<'_> {
    let used = items.iter().map(|item| item.size).sum();
    let mut in_line: Vec<_> = items.iter().filter(|item| item.stays.is_none()).collect();
    in_line.sort_by_key(|item| (item.unused_since, &item.key));
    let mut left = used;
    let goes: Vec<_> = in_line
        .iter()
        .copied()
        .take_while(|item| {
            let is_too_much = left > maximum;
            if is_too_much {
                left -= item.size;
            }
            is_too_much
        })
        .collect();
    let first_in_line = in_line.first().copied().filter(|_| goes.is_empty());
    Choice {
        used,
        goes,
        first_in_line,
        left,
    }
}

/// What the window shows about a maximum.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub used: u64,
    /// In this order.
    pub goes: Vec<Item>,
    pub first_in_line: Option<Item>,
    /// Why the maximum can't be met. Empty if it can.
    pub stays: Vec<Item>,
    /// So many caches are in none of these numbers and lists, and stay.
    pub unknown_sizes: usize,
    /// Then the next job has to download its image again, unless the user has it.
    pub leaves_no_image: bool,
}

impl Usage {
    pub fn new(items: &[Item], maximum: u64, unknown_sizes: usize) -> Self {
        let choice = choose(items, maximum);
        let is_image = |item: &&Item| matches!(item.content, Content::Image { .. });
        let images_that_go = choice.goes.iter().copied().filter(is_image).count();
        let staying = items.iter().filter(|item| item.stays.is_some());
        Self {
            used: choice.used,
            stays: staying.filter(|_| choice.left > maximum).cloned().collect(),
            unknown_sizes,
            leaves_no_image: images_that_go > 0
                && images_that_go == items.iter().filter(is_image).count(),
            first_in_line: choice.first_in_line.cloned(),
            goes: choice.goes.into_iter().cloned().collect(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cache(name: &str, size: u64, unused_since: u64) -> Item {
        Item {
            key: ItemKey::Cache(name.into()),
            content: Content::Runners,
            size,
            unused_since: Some(unused_since),
            stays: None,
        }
    }

    fn names(items: &[&Item]) -> Vec<String> {
        let name = |item: &&Item| match &item.key {
            ItemKey::Image(name) | ItemKey::Cache(name) => name.clone(),
        };
        items.iter().map(name).collect()
    }

    #[test]
    fn what_was_unused_the_longest_goes_first() {
        let old_image = Item {
            unused_since: None,
            ..cache("old", 1, 0)
        };
        // Two of the same time go by their name.
        let items = [
            cache("newest", 10, 9),
            cache("b", 10, 5),
            cache("a", 10, 5),
            cache("first", 10, 1),
            old_image,
        ];

        for (maximum, expected) in [
            (41, vec![]),
            (40, vec!["old"]),
            (39, vec!["old", "first"]),
            (20, vec!["old", "first", "a"]),
            (0, vec!["old", "first", "a", "b", "newest"]),
        ] {
            let choice = choose(&items, maximum);
            assert_eq!(names(&choice.goes), expected, "{maximum}");
            assert!(choice.left <= maximum);
            assert_eq!(choice.used, 41);
        }
    }

    #[test]
    fn says_what_is_first_in_line_while_nothing_goes() {
        let items = [cache("a", 10, 2), cache("b", 10, 1)];

        let enough_room = choose(&items, 20);
        assert_eq!(
            names(&enough_room.first_in_line.into_iter().collect::<Vec<_>>()),
            ["b"]
        );
        assert_eq!(choose(&items, 19).first_in_line, None);
        assert_eq!(choose(&[], 0).first_in_line, None);
    }

    #[test]
    fn goes_past_what_has_to_stay() {
        let used = Item {
            stays: Some(Stays::UsedByJob),
            ..cache("used", 10, 1)
        };
        let items = [used, cache("a", 10, 2), cache("b", 10, 3)];

        let choice = choose(&items, 20);
        assert_eq!((names(&choice.goes), choice.left), (vec!["a".into()], 20));

        let cannot_be_met = choose(&items, 5);
        assert_eq!(names(&cannot_be_met.goes), ["a", "b"]);
        assert_eq!(cannot_be_met.left, 10);
    }

    #[test]
    fn names_what_stays_only_if_that_is_too_much() {
        let used = Item {
            stays: Some(Stays::UsedByJob),
            ..cache("used", 10, 1)
        };
        let items = [used.clone(), cache("a", 10, 2)];

        assert!(Usage::new(&items, 10, 0).stays.is_empty());
        assert_eq!(Usage::new(&items, 9, 0).stays, [used]);
    }

    #[test]
    fn says_when_no_image_is_left() {
        let image = |name: &str, unused_since| Item {
            content: Content::Image {
                names: vec![name.into()],
            },
            ..cache(name, 10, unused_since)
        };
        let items = [cache("cache", 10, 1), image("a", 2), image("b", 3)];

        for (maximum, expected) in [(20, false), (10, false), (9, true)] {
            let usage = Usage::new(&items, maximum, 0);
            assert_eq!(usage.leaves_no_image, expected, "{maximum}");
        }
        assert!(!Usage::new(&items[..1], 0, 0).leaves_no_image);
    }

    #[test]
    fn the_window_reads_what_goes() {
        let cache = Item {
            content: Content::Cache {
                repository: "octo/repo".into(),
                cache: CacheKind::Tools,
            },
            stays: Some(Stays::UsedByContainer { container: None }),
            ..cache("volume", 10, 1)
        };

        assert_eq!(
            serde_json::to_value(Usage::new(&[cache], 0, 2)).unwrap(),
            serde_json::json!({
                "used": 10,
                "goes": [],
                "firstInLine": null,
                "stays": [{
                    "key": { "kind": "cache", "name": "volume" },
                    "content": { "kind": "cache", "repository": "octo/repo", "cache": "tools" },
                    "size": 10,
                    "stays": { "why": "usedByContainer", "container": null }
                }],
                "unknownSizes": 2,
                "leavesNoImage": false
            })
        );
    }
}
