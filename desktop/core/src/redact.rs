//! Takes out of a text what must not be in the app's log or in a problem report: secrets, the
//! home folder and names. Error texts come from the container engine, the system and servers, so
//! nobody can know in advance what is in them.

use crate::secret_pieces::SecretPieces;
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE_NO_PAD};
use base64::Engine;
use regex::{Captures, Regex};
use serde::{Deserialize, Deserializer};
use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::{LazyLock, PoisonError, RwLock};

/// Stands where a secret was.
pub const HIDDEN: &str = "[hidden]";
const HOME: &str = "~";

/// A shorter one would also be found in the middle of ordinary words.
const SHORTEST_SECRET: usize = 6;
/// In bytes. A shorter one is a corrupt entry of the keychain.
const SHORTEST_KEY: usize = 16;
/// Each job brings a credential that works only once, so the old ones can be forgotten.
const REMEMBERED: usize = 100;
/// Text without a space of at least this length is a secret rather than a name if it mixes
/// letters and digits like one. The device key has 43 characters.
const SHORTEST_UNKNOWN_SECRET: usize = 32;
/// What engines write before the ID of an image, which is no secret and says which one it was.
const IMAGE_DIGEST: &str = "sha256:";

#[derive(Default)]
struct Secrets {
    /// The spellings of the device key, which counts for as long as the app runs.
    key: Vec<String>,
    recent: VecDeque<String>,
    pieces: SecretPieces,
}

impl Secrets {
    fn add_recent(&mut self, secret: &str) {
        if let Some(known) = self.recent.iter().position(|known| known == secret) {
            // A token that is still in use must not be forgotten as an old one.
            self.recent.remove(known);
        } else {
            self.pieces.add(secret);
        }
        self.recent.push_back(secret.to_string());
        if self.recent.len() > REMEMBERED {
            if let Some(oldest) = self.recent.pop_front() {
                self.pieces.forget(&oldest);
            }
        }
    }

    fn add_key(&mut self, spelling: String) {
        if !self.key.contains(&spelling) {
            self.pieces.add(&spelling);
            self.key.push(spelling);
        }
    }
}

static SECRETS: LazyLock<RwLock<Secrets>> = LazyLock::new(RwLock::default);

/// Makes sure that `secret` is never logged or reported. Call it as soon as the app has one.
pub fn remember(secret: &str) {
    if secret.len() < SHORTEST_SECRET {
        return;
    }
    let mut secrets = SECRETS.write().unwrap_or_else(PoisonError::into_inner);
    secrets.add_recent(secret);
}

/// Like [`remember`], for a key made of bytes, however it is written.
pub fn remember_key(key: &[u8]) {
    if key.len() < SHORTEST_KEY {
        return;
    }
    let hex: String = key.iter().map(|byte| format!("{byte:02x}")).collect();
    let spellings = [
        // With the padding first, or the padding would stay.
        STANDARD.encode(key),
        URL_SAFE_NO_PAD.encode(key),
        STANDARD_NO_PAD.encode(key),
        hex.to_uppercase(),
        hex,
        format!("{key:?}"),
    ];
    let mut secrets = SECRETS.write().unwrap_or_else(PoisonError::into_inner);
    for spelling in spellings {
        secrets.add_key(spelling);
    }
}

/// For a field that holds a secret: it is remembered before anything else can see it.
pub fn remembered<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let secret = String::deserialize(deserializer)?;
    remember(&secret);
    Ok(secret)
}

/// Like [`remembered`], for a field that can be missing.
pub fn remembered_if_any<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    let secret = Option::<String>::deserialize(deserializer)?;
    if let Some(secret) = &secret {
        remember(secret);
    }
    Ok(secret)
}

/// Hides the secrets the app knows, and whatever else looks like one.
pub fn without_secrets(text: &str) -> String {
    let text = without_known_secrets(text);
    let text = SHAPES.iter().fold(text, |text, shape| shape.hide(&text));
    without_long_codes(&text)
}

/// Hides only the secrets the app knows. Everything else stays as it is.
fn without_known_secrets(text: &str) -> String {
    replace_known_secrets(text, |_| HIDDEN.to_string())
}

/// The same for a text whose lines matter: there are as many as before, also where a secret goes
/// over several of them.
pub fn lines_without_known_secrets(text: &str) -> String {
    replace_known_secrets(text, |secret| {
        let hidden: Vec<_> = secret.split('\n').map(|_| HIDDEN).collect();
        hidden.join("\n")
    })
}

fn replace_known_secrets(text: &str, replacement: impl Fn(&str) -> String) -> String {
    let secrets = SECRETS.read().unwrap_or_else(PoisonError::into_inner);
    let mut text = text.to_string();
    for secret in secrets.key.iter().chain(&secrets.recent) {
        if text.contains(secret.as_str()) {
            text = text.replace(secret.as_str(), &replacement(secret));
        }
    }
    secrets.pieces.hide(&text, replacement)
}

/// How a kind of secret looks, and what to write for it.
struct Shape {
    pattern: Regex,
    replacement: &'static str,
}

impl Shape {
    fn new(pattern: &str, replacement: &'static str) -> Self {
        Self {
            pattern: regex(pattern),
            replacement,
        }
    }

    fn hide(&self, text: &str) -> String {
        self.pattern
            .replace_all(text, self.replacement)
            .into_owned()
    }
}

/// What a value is called that must not be shown.
const SECRET_NAMES: &str = "(?:token|secret|passwo?r?d|passphrase|credential|jit[_-]?config|\
    api[_-]?key|private[_-]?key|signature|nonce)";

static SHAPES: LazyLock<[Shape; 12]> = LazyLock::new(|| {
    [
        // A private key in a file.
        Shape::new(
            r"(?s)-----BEGIN [A-Z ]+-----.*?(?:-----END [A-Z ]+-----|$)",
            HIDDEN,
        ),
        // The query of an address: sign-ins and links carry their codes there.
        Shape::new(
            r#"([a-zA-Z][\w+.-]*://[^\s?"'<>]+)\?[^\s"'<>]+"#,
            "$1?[hidden]",
        ),
        // A user name and password in an address. The password can have an @ as well.
        Shape::new(r#"(://)[^\s/"']+@"#, "$1[hidden]@"),
        // Tokens of GitHub, Docker Hub and GitLab.
        Shape::new(
            r"\b(?:gh[a-z]_|github_pat_|dckr_pat_|glpat-)[\w.-]*[\w-]",
            HIDDEN,
        ),
        // JSON in base64, which is what sign-in tokens and a runner's credential are, also cut off.
        Shape::new(r"\b(?:eyI|eyJ|ewog|ewoJ|ew0K)[\w+/=.-]{8,}", HIDDEN),
        // A key as a list of its bytes.
        Shape::new(r"\[?(?:\d{1,3}\s*,\s*){15,}\d{1,3}\]?", HIDDEN),
        // A value that is called a secret, in quotes and so with spaces and commas.
        Shape::new(
            &format!(
                r#"(?i)((?:authorization|{SECRET_NAMES}[\w-]*)[\\"']*\s*[=:]\s*\\*")[^"\\\n]+"#
            ),
            "$1[hidden]",
        ),
        // The same without quotes.
        Shape::new(
            r#"(?i)(authorization[\\"']*\s*[=:]\s*[\\"']*)(?:(?:bearer|basic|token)\s+)?[^\s"'\\,;&}]+"#,
            "$1[hidden]",
        ),
        Shape::new(
            &format!(r#"(?i)({SECRET_NAMES}[\w-]*[\\"']*\s*[=:]\s*[\\"']*)[^\s"'\\,;&}}]+"#),
            "$1[hidden]",
        ),
        Shape::new(r"(?i)\b(bearer\s+)[\w+/=.~-]{8,}", "$1[hidden]"),
        // The code that the user types on GitHub to sign in.
        Shape::new(r"\b[A-Z0-9]{4}-[A-Z0-9]{4}\b", HIDDEN),
        Shape::new(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+", HIDDEN),
    ]
});

/// Letters, digits and the other characters of base64, for longer than any name.
static LONG_CODE: LazyLock<Regex> = LazyLock::new(|| regex(r"[A-Za-z0-9+/_=-]{32,}"));

fn without_long_codes(text: &str) -> String {
    LONG_CODE
        .replace_all(text, |found: &Captures<'_>| {
            let code = &found[0];
            // A slash can be a part of base64, or stand between the folders of a path.
            if code.split('/').any(is_mixed_code) {
                return HIDDEN.to_string();
            }
            let start = found.get(0).map_or(0, |found| found.start());
            if text[..start].ends_with(IMAGE_DIGEST) {
                return code.to_string();
            }
            let parts: Vec<_> = code
                .split('/')
                .map(|part| if is_hex_code(part) { HIDDEN } else { part })
                .collect();
            parts.join("/")
        })
        .into_owned()
}

fn is_mixed_code(part: &str) -> bool {
    let has = |test: fn(&u8) -> bool| part.as_bytes().iter().any(test);
    part.len() >= SHORTEST_UNKNOWN_SECRET
        && has(u8::is_ascii_uppercase)
        && has(u8::is_ascii_lowercase)
        && has(u8::is_ascii_digit)
}

fn is_hex_code(part: &str) -> bool {
    part.len() >= SHORTEST_UNKNOWN_SECRET && part.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// A folder of a person on macOS, Windows or Linux, with the separators as they are or as they
/// look in JSON and in addresses. Also finds the ones inside an engine's virtual machine.
static ANY_HOME: LazyLock<Regex> = LazyLock::new(|| {
    let separator = r"(?:/|\\\\|\\|%2F|%5C)";
    let drive = r"(?:\b[a-z]:)?";
    let name = r#"[^/\\%\s"'`:;,<>|?*()\[\]{}]+"#;
    regex(&format!(
        "(?i){drive}{separator}(?:Users|home){separator}{name}"
    ))
});

/// Writes `~` for the home folder, whose name is usually the user's.
pub fn without_home(text: &str, home: &Path) -> String {
    let text = Names::new(home_spellings(home).map(|home| (home, HOME.to_string()))).replace(text);
    ANY_HOME.replace_all(&text, HOME).into_owned()
}

/// The home folder as it is, in JSON, with the other system's slashes, and in an address.
fn home_spellings(home: &Path) -> impl Iterator<Item = String> {
    let home = home.to_string_lossy();
    let home = home.trim_end_matches(['/', '\\']).to_string();
    let slashes = home.replace('\\', "/");
    [
        home.replace('\\', r"\\"),
        slashes.replace('/', "%2F"),
        slashes,
        home,
    ]
    .into_iter()
}

/// Names and what to write for them.
pub struct Names {
    /// By the first byte in lower case, so that a long log with many names doesn't take seconds.
    /// The longest name first, as it can contain a shorter one.
    replacements: HashMap<u8, Vec<(String, String)>>,
}

impl Names {
    pub fn new(replacements: impl IntoIterator<Item = (String, String)>) -> Self {
        let mut by_start: HashMap<u8, Vec<_>> = HashMap::new();
        for (name, replacement) in replacements {
            if let Some(first) = name.bytes().next() {
                let same_start = by_start.entry(first.to_ascii_lowercase()).or_default();
                same_start.push((name, replacement));
            }
        }
        for names in by_start.values_mut() {
            names.sort_by_key(|(name, _)| std::cmp::Reverse(name.len()));
        }
        Self {
            replacements: by_start,
        }
    }

    /// Replaces each name where it isn't a part of a longer word. Capital letters don't matter.
    pub fn replace(&self, text: &str) -> String {
        let mut replaced = String::with_capacity(text.len());
        let mut rest = text;
        let mut before = None;
        while let Some(next) = rest.chars().next() {
            let found = self
                .replacements
                .get(&rest.as_bytes()[0].to_ascii_lowercase())
                .and_then(|names| {
                    let mut names = names.iter();
                    names.find(|(name, _)| starts_with_word(before, rest, name))
                });
            let length = match found {
                Some((name, replacement)) => {
                    replaced.push_str(replacement);
                    name.len()
                }
                None => {
                    replaced.push(next);
                    next.len_utf8()
                }
            };
            before = rest[..length].chars().next_back();
            rest = &rest[length..];
        }
        replaced
    }
}

fn starts_with_word(before: Option<char>, text: &str, name: &str) -> bool {
    let Some((found, after)) = text.split_at_checked(name.len()) else {
        return false;
    };
    let goes_on = |one: Option<char>, other: Option<char>| {
        one.is_some_and(char::is_alphanumeric) && other.is_some_and(char::is_alphanumeric)
    };
    found.eq_ignore_ascii_case(name)
        && !goes_on(before, found.chars().next())
        && !goes_on(found.chars().next_back(), after.chars().next())
}

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("the pattern is part of the program")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn mira() -> PathBuf {
        PathBuf::from("/Users/mira")
    }

    #[test]
    fn hides_a_secret_the_app_was_given() {
        remember("correct horse battery");

        assert_eq!(
            without_secrets("denied: correct horse battery, try again"),
            "denied: [hidden], try again"
        );
    }

    #[test]
    fn an_empty_or_tiny_secret_does_not_blank_the_text() {
        remember("");
        remember("a");
        remember_key(&[]);

        assert_eq!(without_secrets("a plain text"), "a plain text");
    }

    #[test]
    fn hides_a_key_however_it_is_written() {
        // The bytes 0, 1, … 31.
        let key: Vec<u8> = (0..32).collect();
        remember_key(&key);

        for written in [
            "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
            "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
            "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
            "000102030405060708090A0B0C0D0E0F101112131415161718191A1B1C1D1E1F",
            "[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31]",
        ] {
            let text = without_secrets(&format!("could not save {written} there"));
            assert_eq!(text, "could not save [hidden] there");
        }
    }

    #[test]
    fn a_secret_that_is_used_again_is_not_forgotten_as_an_old_one() {
        let mut secrets = Secrets::default();
        secrets.add_recent("used once");
        secrets.add_recent("used again");
        for job in 1..REMEMBERED {
            secrets.add_recent(&format!("credential of job {job}"));
            secrets.add_recent("used again");
        }

        assert_eq!(secrets.recent.len(), REMEMBERED);
        assert!(secrets.recent.iter().any(|secret| secret == "used again"));
        assert!(!secrets.recent.iter().any(|secret| secret == "used once"));
    }

    /// Bytes without a pattern, so that no piece of them can be in the text by chance.
    fn noise(name: &str, length: usize) -> Vec<u8> {
        use sha2::{Digest, Sha256};
        (0u32..)
            .flat_map(|block| Sha256::digest(format!("{name} {block}")))
            .take(length)
            .collect()
    }

    fn wrapped(text: &str, width: usize, separator: &str) -> String {
        let lines = text.as_bytes().chunks(width);
        let lines: Vec<_> = lines
            .map(|line| std::str::from_utf8(line).unwrap())
            .collect();
        lines.join(separator)
    }

    #[test]
    fn hides_a_known_secret_that_is_cut_wrapped_or_escaped() {
        let key = noise("a key", 32);
        remember_key(&key);
        let credential = STANDARD.encode(noise("a credential", 300));
        remember(&credential);
        let in_address = credential
            .replace('+', "%2B")
            .replace('/', "%2f")
            .replace('=', "%3D");
        let hex: Vec<_> = key.iter().map(|byte| format!("{byte:02x}")).collect();
        let written = STANDARD.encode(&key);

        for text in [
            written[..24].to_string(),
            written[15..].to_string(),
            wrapped(&written, 10, "\n"),
            hex.join(":"),
            credential[credential.len() - 28..].to_string(),
            wrapped(&credential, 20, "\n"),
            // As a line break and a slash look in JSON.
            wrapped(&credential, 20, "\\n"),
            credential.replace('/', "\\/"),
            in_address,
        ] {
            let hidden = without_secrets(&format!("denied: {text}, try again"));

            let left = hidden.replace(HIDDEN, "");
            assert!(left.len() < "denied: , try again".len() + 12, "{hidden}");
            assert!(hidden.starts_with("denied: ") && hidden.ends_with(", try again"));
        }
    }

    #[test]
    fn hides_what_looks_like_a_secret_although_nobody_named_it() {
        for (text, expected) in [
            (
                "bad token ghu_16C7e42F292c6912E7710c838347Ae178B4a!",
                "bad token [hidden]!",
            ),
            (
                "ghs_123456_eyJhbGciOiJ9.eyJpc3MiOiIx.c2ln failed",
                "[hidden] failed",
            ),
            (
                "github_pat_11ABCDEFG0_abcdefghijklmnop failed",
                "[hidden] failed",
            ),
            (
                "Authorization: Bearer abc123def456",
                "Authorization: [hidden]",
            ),
            (
                r#"{"password":"hunter2","a":1}"#,
                r#"{"password":"[hidden]","a":1}"#,
            ),
            (
                r#"{"password":"hunter 2, long;pw&x","a":1}"#,
                r#"{"password":"[hidden]","a":1}"#,
            ),
            (
                r#"{\"Authorization\":\"Digest one, two\"}"#,
                r#"{\"Authorization\":\"[hidden]\"}"#,
            ),
            ("Authorization: token abc123def", "Authorization: [hidden]"),
            ("sent Bearer abc123def to it", "sent Bearer [hidden] to it"),
            (
                r#"env \"BACKYARD_CI_JIT_CONFIG=ab/cd+ef==\" is bad"#,
                r#"env \"BACKYARD_CI_JIT_CONFIG=[hidden]\" is bad"#,
            ),
            ("cut off: eyIucnVubmVyIjoi…", "cut off: [hidden]…"),
            (
                "https://auth.docker.io/token?account=mira&key=1 answered 504",
                "https://auth.docker.io/token?[hidden] answered 504",
            ),
            (
                "no route to https://mira:pw@registry.example/v2/",
                "no route to https://[hidden]@registry.example/v2/",
            ),
            (
                "bad proxy http://mira:p@ss@proxy:3128/",
                "bad proxy http://[hidden]@proxy:3128/",
            ),
            ("enter 7F3A-19BC now", "enter [hidden] now"),
            (
                "mail to mira.k@example.com failed",
                "mail to [hidden] failed",
            ),
            (
                "-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY----- end",
                "[hidden] end",
            ),
            (
                "bytes [1,22,\n 133, 4,5,61,7,80,9,41,30,52,33,94,35,76,17] and [1, 2, 3]",
                "bytes [hidden] and [1, 2, 3]",
            ),
            (
                "stray Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZmdoaWprbG1ub3A= here",
                "stray [hidden] here",
            ),
            (
                "no container 4bf5122f344554c53bde2ebb8cd2b7e3d1600ad631c385a5d7cce23c7785459a",
                "no container [hidden]",
            ),
        ] {
            assert_eq!(without_secrets(text), expected);
            assert_eq!(without_secrets(expected), expected, "a second time");
        }
    }

    #[test]
    fn keeps_what_explains_a_problem() {
        for text in [
            "job 415 of run 20418415: could not pull ghcr.io/catthehacker/ubuntu:act-24.04",
            "manifest for node@sha256:4bf5122f344554c53bde2ebb8cd2b7e3d1600ad631c385a5d7cce23c7785459a not found",
            "could not create backyard-ci-cache-octo-org--my.repo-workspace: no space left on device",
            "could not remove container backyard-ci-20418415-415-runner",
            "2026-12-24T09:15:02Z info  Backyard 0.1.0-beta.2 on macOS 27.3 (aarch64)",
            "could not open ~/Library/Application Support/dev.backyard-ci.desktop/settings.json",
            "https://registry.example/v2/node@sha256:4bf5122f344554c53bde2ebb8cd2b7e3d1600ad631c385a5d7cce23c7785459a",
            r"no answer from \\.\pipe\dockerDesktopLinuxEngine within 5 s",
        ] {
            assert_eq!(without_secrets(text), text);
        }
    }

    #[test]
    fn shortens_the_home_folder() {
        for (text, expected) in [
            (
                "no /Users/mira/.orbstack/run/docker.sock",
                "no ~/.orbstack/run/docker.sock",
            ),
            ("cd /Users/mira", "cd ~"),
            // Somebody else's, such as the one inside an engine's virtual machine.
            (
                "no /home/mira.linux/x and /Users/miranda/y",
                "no ~/x and ~/y",
            ),
            (
                "unix://%2FUsers%2Fmira%2Fdocker.sock",
                "unix://~%2Fdocker.sock",
            ),
            (
                r"C:\Users\Mira\AppData and C:\\Users\\Mira\\x",
                r"~\AppData and ~\\x",
            ),
        ] {
            assert_eq!(without_home(text, &mira()), expected);
        }
    }

    #[test]
    fn shortens_a_home_folder_in_an_unusual_place() {
        let windows = PathBuf::from(r"D:\Profiles\Mira K");

        assert_eq!(
            without_home(
                r#"{"path":"d:\\profiles\\mira k\\x"} D:/Profiles/Mira K/y"#,
                &windows
            ),
            r#"{"path":"~\\x"} ~/y"#
        );
        assert_eq!(
            without_home("/srv/mira2 /srv/mira/x", Path::new("/srv/mira")),
            "/srv/mira2 ~/x"
        );
    }

    #[test]
    fn a_missing_home_folder_changes_nothing() {
        for home in ["", "/"] {
            assert_eq!(without_home("a / b", Path::new(home)), "a / b");
        }
    }
}
