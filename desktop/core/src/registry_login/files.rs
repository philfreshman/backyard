//! Reads the files in which Docker and Podman keep logins, or the name of the helper that has them.
//! Docker: https://docs.docker.com/reference/cli/docker/login/#credential-stores
//! Podman: https://github.com/containers/image/blob/main/docs/containers-auth.json.5.md

use super::{LoginProblem, Secret, DOCKER_HUB_ADDRESS};
use crate::images::{full_name, registry, DOCKER_HUB, DOCKER_HUB_INDEX};
use crate::redact;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::Deserialize;
use std::collections::BTreeMap;
use std::io::ErrorKind;
use std::path::PathBuf;

#[derive(Debug, Clone)]
pub(super) struct LoginFile {
    path: PathBuf,
    keys: Keys,
}

/// Under which names a file has its logins.
#[derive(Debug, Clone, Copy)]
enum Keys {
    /// The registry.
    OfDocker,
    /// The registry, or only a part of what is on it, such as `quay.io/octo`.
    OfPodman,
}

/// Where the login for an image is.
pub(super) enum Kept {
    Nowhere,
    InFile(Secret),
    /// `key` is what the helper has to be asked for.
    WithHelper {
        name: String,
        key: String,
    },
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Contents {
    auths: BTreeMap<String, Entry>,
    /// The helper for all registries that have none in `cred_helpers`.
    creds_store: Option<String>,
    cred_helpers: BTreeMap<String, String>,
}

/// Without any of these, the entry only says that a helper has the login.
#[derive(Default, Deserialize)]
#[serde(default)]
struct Entry {
    /// `user:password` in base64.
    auth: Option<String>,
    username: Option<String>,
    password: Option<String>,
    identitytoken: Option<String>,
}

impl LoginFile {
    pub fn of_docker(path: PathBuf) -> Self {
        let keys = Keys::OfDocker;
        Self { path, keys }
    }

    pub fn of_podman(path: PathBuf) -> Self {
        let keys = Keys::OfPodman;
        Self { path, keys }
    }

    pub fn look_up(&self, reference: &str) -> Result<Kept, LoginProblem> {
        let unreadable = || LoginProblem::File(self.path.clone());
        let text = match std::fs::read(&self.path) {
            Ok(text) => text,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Kept::Nowhere),
            Err(_) => return Err(unreadable()),
        };
        // The error of `serde_json` can quote the login.
        let contents: Contents = serde_json::from_slice(&text).map_err(|_| unreadable())?;
        let key = self.keys.of_registry(registry(reference));
        let helper = contents.cred_helpers.get(key);
        let helper = helper.or(contents.creds_store.as_ref());
        if let Some(name) = helper.filter(|name| !name.is_empty()) {
            if !is_helper_name(name) {
                return Err(LoginProblem::HelperName(self.path.clone()));
            }
            return Ok(Kept::WithHelper {
                name: name.clone(),
                key: key.to_string(),
            });
        }
        let Some(entry) = self.keys.find(contents.auths, reference) else {
            return Ok(Kept::Nowhere);
        };
        let secret = entry.secret().map_err(|NotReadable| unreadable())?;
        Ok(secret.map_or(Kept::Nowhere, Kept::InFile))
    }
}

/// It becomes a part of the name of a program, and of a message.
fn is_helper_name(name: &str) -> bool {
    name.chars()
        .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
}

impl Keys {
    fn of_registry(self, registry: &str) -> &str {
        match (self, registry) {
            (Self::OfDocker, DOCKER_HUB) => DOCKER_HUB_ADDRESS,
            _ => registry,
        }
    }

    fn find(self, mut auths: BTreeMap<String, Entry>, reference: &str) -> Option<Entry> {
        let registry = registry(reference);
        let exact = match self {
            Self::OfDocker => vec![self.of_registry(registry).to_string()],
            Self::OfPodman => from_most_specific(reference),
        };
        if let Some(entry) = exact.iter().find_map(|key| auths.remove(key)) {
            return Some(entry);
        }
        // Older versions of both kept whole addresses.
        let is_registry = |key: &str| self.host(key) == Some(registry);
        let mut entries = auths.into_iter();
        entries.find_map(|(key, entry)| is_registry(&key).then_some(entry))
    }

    /// The registry in an address such as `https://ghcr.io/v2/`. For Podman, `ghcr.io/octo` isn't
    /// one: a login that is only for a part of a registry must not be used for the rest of it.
    fn host(self, key: &str) -> Option<&str> {
        let address = key
            .strip_prefix("https://")
            .or_else(|| key.strip_prefix("http://"));
        let address = match self {
            Self::OfDocker => address.or(Some(key)),
            Self::OfPodman => address,
        };
        address?.split('/').next().map(|host| match host {
            DOCKER_HUB_INDEX => DOCKER_HUB,
            host => host,
        })
    }
}

/// The name of the image without its version, then each folder that it is in, and the registry last.
fn from_most_specific(reference: &str) -> Vec<String> {
    let name = full_name(reference);
    let name = name.split('@').next().unwrap_or_default();
    let last = name.rfind('/').unwrap_or_default();
    let name = match name[last..].find(':') {
        Some(tag) => &name[..last + tag],
        None => name,
    };
    let folders = name.rmatch_indices('/').map(|(end, _)| &name[..end]);
    [name]
        .into_iter()
        .chain(folders)
        .map(String::from)
        .collect()
}

struct NotReadable;

impl Entry {
    fn secret(self) -> Result<Option<Secret>, NotReadable> {
        let filled = |text: Option<String>| text.filter(|text| !text.is_empty());
        if let Some(token) = filled(self.identitytoken) {
            return Ok(Some(Secret::identity_token(token)));
        }
        if let Some(auth) = filled(self.auth) {
            redact::remember(&auth);
            return decoded(&auth).map(Some);
        }
        let login = filled(self.username).zip(filled(self.password));
        Ok(login.map(|(user, password)| Secret::password(user, password)))
    }
}

fn decoded(auth: &str) -> Result<Secret, NotReadable> {
    let text = STANDARD.decode(auth).map_err(|_| NotReadable)?;
    let text = String::from_utf8(text).map_err(|_| NotReadable)?;
    let (user, password) = text.split_once(':').ok_or(NotReadable)?;
    // Docker filled it up with zeros once.
    let password = password.trim_matches('\0');
    Ok(Secret::password(user.into(), password.into()))
}
