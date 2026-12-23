//! The real updater plugin with the app's own configuration, against a local server. Only the key,
//! made for each test, and the address differ from what ships.

use super::*;
use backyard_core::updates::Updater as _;
use base64::Engine as _;
use minisign::KeyPair;
use serde_json::json;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use tauri::test::{mock_builder, mock_context, noop_assets, MockRuntime};
use tauri::App;

/// The version of Tauri's mock app.
const CURRENT: &str = "0.1.0";
const NEWER: &str = "0.2.0";
const PACKAGE: &[u8] = b"the new version";

struct Reply {
    body: Vec<u8>,
    /// How much the server says it sends.
    announced: usize,
}

/// Serves one manifest and one package.
struct Server {
    address: String,
    replies: Arc<Mutex<HashMap<String, Reply>>>,
}

impl Server {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let replies = Arc::new(Mutex::new(HashMap::new()));
        let served = replies.clone();
        std::thread::spawn(move || {
            for connection in listener.incoming() {
                serve(connection.unwrap(), &served.lock().unwrap());
            }
        });
        Self { address, replies }
    }

    fn put(&self, path: &str, body: impl Into<Vec<u8>>) {
        let body = body.into();
        let announced = body.len();
        self.replies
            .lock()
            .unwrap()
            .insert(path.into(), Reply { body, announced });
    }
}

fn serve(mut connection: TcpStream, replies: &HashMap<String, Reply>) {
    let mut lines = BufReader::new(connection.try_clone().unwrap()).lines();
    let request = lines.next().unwrap().unwrap();
    while lines.next().is_some_and(|line| !line.unwrap().is_empty()) {}
    let path = request.split(' ').nth(1).unwrap();
    let answer = match replies.get(path) {
        Some(Reply { body, announced }) => {
            let head = format!("HTTP/1.1 200 OK\r\nContent-Length: {announced}\r\n\r\n");
            [head.as_bytes(), body].concat()
        }
        None => b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n".to_vec(),
    };
    // The client may hang up early.
    let _ = connection.write_all(&answer);
}

fn base64(text: impl AsRef<[u8]>) -> String {
    base64::engine::general_purpose::STANDARD.encode(text)
}

/// Signs like `tauri signer sign --app-version <version>`.
fn sign(key: &KeyPair, package: &[u8], version: &str) -> String {
    let comment = format!("timestamp:1800000000\tfile:Backyard.app.tar.gz\tversion:{version}");
    sign_with_comment(key, package, &comment)
}

fn sign_with_comment(key: &KeyPair, package: &[u8], comment: &str) -> String {
    let signature = minisign::sign(Some(&key.pk), &key.sk, package, Some(comment), None).unwrap();
    base64(signature.into_string())
}

struct Release {
    server: Server,
    key: KeyPair,
}

impl Release {
    /// A release that is signed as it should be.
    fn new(version: &str) -> Self {
        let release = Self {
            server: Server::start(),
            key: KeyPair::generate_unencrypted_keypair().unwrap(),
        };
        release.publish(version, PACKAGE, &sign(&release.key, PACKAGE, version));
        release
    }

    fn publish(&self, version: &str, package: &[u8], signature: &str) {
        self.server.put("/package", package);
        self.announce(
            version,
            json!({
                "url": format!("{}/package", self.server.address),
                "signature": signature
            }),
        );
    }

    fn announce(&self, version: &str, platform: serde_json::Value) {
        let manifest = json!({
            "version": version,
            "notes": "- Faster starts\n- <b>Fewer</b> bugs",
            "pub_date": "2026-12-23T12:00:00Z",
            "platforms": { tauri_plugin_updater::target().unwrap(): platform }
        });
        self.server.put("/latest.json", manifest.to_string());
    }

    fn app(&self) -> App<MockRuntime> {
        self.app_of_version(CURRENT)
    }

    fn app_of_version(&self, version: &str) -> App<MockRuntime> {
        let mut context = mock_context(noop_assets());
        context.package_info_mut().version = version.parse().unwrap();
        let mut config: serde_json::Value =
            serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        let mut updater = config["plugins"]["updater"].take();
        updater["pubkey"] = json!(base64(self.key.pk.to_box().unwrap().into_string()));
        updater["endpoints"] = json!([format!("{}/latest.json", self.server.address)]);
        context
            .config_mut()
            .plugins
            .0
            .insert("updater".into(), updater);
        mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(context)
            .unwrap()
    }
}

/// Checks and downloads like the app does.
async fn fetch(app: &App<MockRuntime>) -> Result<(), DownloadError> {
    let updater = PluginUpdater::new(app.handle().clone());
    assert_eq!(updater.check().await.unwrap().unwrap().version, NEWER);
    updater.download().await
}

fn is_refused(result: Result<(), DownloadError>) -> bool {
    matches!(result, Err(DownloadError::Refused(_)))
}

#[tokio::test(flavor = "multi_thread")]
async fn accepts_a_signed_update() {
    let release = Release::new(NEWER);
    let app = release.app();
    let updater = PluginUpdater::new(app.handle().clone());

    let offer = updater.check().await.unwrap().unwrap();

    assert_eq!(offer.version, NEWER);
    assert_eq!(offer.notes, "- Faster starts\n- <b>Fewer</b> bugs");
    assert_eq!(updater.download().await, Ok(()));
}

#[tokio::test(flavor = "multi_thread")]
async fn refuses_an_update_that_was_changed() {
    let release = Release::new(NEWER);
    release.server.put("/package", "the new versioN");

    assert!(is_refused(fetch(&release.app()).await));
}

#[tokio::test(flavor = "multi_thread")]
async fn refuses_an_update_without_a_signature() {
    let release = Release::new(NEWER);
    release.publish(NEWER, PACKAGE, "");
    assert!(is_refused(fetch(&release.app()).await));

    // Left out altogether, the whole announcement counts for nothing.
    let url = format!("{}/package", release.server.address);
    release.announce(NEWER, json!({ "url": url }));
    let app = release.app();
    assert!(PluginUpdater::new(app.handle().clone())
        .check()
        .await
        .is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn refuses_an_update_signed_with_another_key() {
    let release = Release::new(NEWER);
    let other = KeyPair::generate_unencrypted_keypair().unwrap();
    release.publish(NEWER, PACKAGE, &sign(&other, PACKAGE, NEWER));

    assert!(is_refused(fetch(&release.app()).await));
}

#[tokio::test(flavor = "multi_thread")]
async fn refuses_an_old_version_announced_as_a_new_one() {
    let release = Release::new(NEWER);
    release.publish(NEWER, PACKAGE, &sign(&release.key, PACKAGE, "0.0.9"));
    assert!(is_refused(fetch(&release.app()).await));

    let without_version = sign_with_comment(&release.key, PACKAGE, "timestamp:1800000000");
    release.publish(NEWER, PACKAGE, &without_version);
    assert!(is_refused(fetch(&release.app()).await));
}

#[tokio::test(flavor = "multi_thread")]
async fn offers_neither_the_same_nor_an_older_version() {
    for version in [CURRENT, "0.0.9"] {
        let release = Release::new(version);
        let app = release.app();

        let offer = PluginUpdater::new(app.handle().clone()).check().await;

        assert_eq!(offer, Ok(None), "{version}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn offers_a_test_version_only_to_those_who_use_one() {
    let release = Release::new("0.2.0-beta.2");

    let normal = release.app();
    let tester = release.app_of_version("0.2.0-beta.1");

    let offer = |app: &App<MockRuntime>| PluginUpdater::new(app.handle().clone());
    assert_eq!(offer(&normal).check().await, Ok(None));
    assert_eq!(
        offer(&tester).check().await.unwrap().unwrap().version,
        "0.2.0-beta.2"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_download_that_breaks_off_is_no_update() {
    let release = Release::new(NEWER);
    release.server.replies.lock().unwrap().insert(
        "/package".into(),
        Reply {
            body: PACKAGE[..5].to_vec(),
            announced: PACKAGE.len(),
        },
    );

    assert!(matches!(
        fetch(&release.app()).await,
        Err(DownloadError::Failed(_))
    ));
}

#[tokio::test(flavor = "multi_thread")]
async fn says_so_when_there_is_nothing_to_find() {
    let release = Release::new(NEWER);
    release.server.replies.lock().unwrap().clear();
    let app = release.app();

    let error = PluginUpdater::new(app.handle().clone())
        .check()
        .await
        .unwrap_err();

    assert_eq!(error, "GitHub has no information about a newer version");
}

#[test]
fn is_off_until_the_public_key_is_set() {
    let release = Release::new(NEWER);

    assert!(has_public_key(release.app().handle()));
    let shipped: serde_json::Value =
        serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
    let key = shipped["plugins"]["updater"]["pubkey"].as_str().unwrap();
    assert_eq!(is_public_key(key), !key.is_empty());
}

#[cfg(target_os = "macos")]
mod on_macos {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    /// A folder that looks like an app, and says which version it is.
    fn fake_app(folder: &Path, version: &str) -> PathBuf {
        let app = folder.join("Backyard.app");
        std::fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
        std::fs::write(app.join("Contents/MacOS/backyard-ci"), version).unwrap();
        app
    }

    fn version_of(app: &Path) -> String {
        std::fs::read_to_string(app.join("Contents/MacOS/backyard-ci")).unwrap()
    }

    /// The archive the Tauri bundler makes of an app.
    fn archive(app: &Path) -> Vec<u8> {
        let tar = Command::new("tar")
            // Leaves out the extra files macOS's tar adds, which Tauri's bundler doesn't have.
            .env("COPYFILE_DISABLE", "1")
            .args(["-czf", "-", "-C"])
            .arg(app.parent().unwrap())
            .arg("Backyard.app")
            .output()
            .unwrap();
        assert!(tar.status.success());
        tar.stdout
    }

    struct Installed {
        _dirs: [tempfile::TempDir; 2],
        app: PathBuf,
        package: Vec<u8>,
    }

    fn installed() -> Installed {
        let (applications, build) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let app = fake_app(applications.path(), CURRENT);
        let package = archive(&fake_app(build.path(), NEWER));
        Installed {
            _dirs: [applications, build],
            app,
            package,
        }
    }

    fn updater_of(app: &App<MockRuntime>, installed: &Path) -> PluginUpdater<MockRuntime> {
        PluginUpdater {
            executable: installed.join("Contents/MacOS/backyard-ci"),
            ..PluginUpdater::new(app.handle().clone())
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn replaces_the_app_with_the_new_version() {
        let installed = installed();
        let release = Release::new(NEWER);
        let signature = sign(&release.key, &installed.package, NEWER);
        release.publish(NEWER, &installed.package, &signature);
        let app = release.app();
        let updater = updater_of(&app, &installed.app);

        updater.check().await.unwrap().unwrap();
        updater.download().await.unwrap();
        assert_eq!(version_of(&installed.app), CURRENT);
        updater.install().await.unwrap();

        assert_eq!(version_of(&installed.app), NEWER);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn leaves_the_app_as_it_is_if_the_update_is_refused() {
        let installed = installed();
        let release = Release::new(NEWER);
        let other = sign(&release.key, PACKAGE, NEWER);
        release.publish(NEWER, &installed.package, &other);
        let app = release.app();
        let updater = updater_of(&app, &installed.app);

        updater.check().await.unwrap().unwrap();
        assert!(is_refused(updater.download().await));
        assert!(updater.install().await.is_err());

        assert_eq!(version_of(&installed.app), CURRENT);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn leaves_the_app_as_it_is_if_the_archive_cannot_be_unpacked() {
        let installed = installed();
        let release = Release::new(NEWER);
        let app = release.app();
        let updater = updater_of(&app, &installed.app);

        updater.check().await.unwrap().unwrap();
        updater.download().await.unwrap();
        assert!(updater.install().await.is_err());

        assert_eq!(version_of(&installed.app), CURRENT);
    }

    #[test]
    fn knows_whether_the_app_can_be_replaced() {
        let installed = installed();
        let folder = installed.app.parent().unwrap();
        let place = || place_of(&installed.app.join("Contents/MacOS/backyard-ci"));
        assert_eq!(place(), Place::Replaceable);

        let writable = std::fs::metadata(folder).unwrap().permissions();
        std::fs::set_permissions(folder, std::fs::Permissions::from_mode(0o555)).unwrap();
        let without_access = place();
        std::fs::set_permissions(folder, writable).unwrap();
        assert_eq!(without_access, Place::NeedsPermission);
    }

    #[test]
    fn cannot_replace_an_app_on_a_disk_image_or_a_hidden_copy() {
        // macOS keeps the system itself on a disk nobody can write to.
        let system = Path::new("/System/Applications/Calculator.app/Contents/MacOS/Calculator");
        assert_eq!(place_of(system), Place::ReadOnly);

        let hidden = tempfile::tempdir().unwrap();
        let app = fake_app(&hidden.path().join("AppTranslocation/1234/d"), CURRENT);
        assert_eq!(
            place_of(&app.join("Contents/MacOS/backyard-ci")),
            Place::ReadOnly
        );
    }

    #[test]
    fn replaces_only_a_real_app() {
        assert!(is_app(Path::new(
            "/Applications/Backyard.app/Contents/MacOS/backyard-ci"
        )));
        assert!(!is_app(Path::new("/work/target/debug/backyard-ci")));
    }
}
