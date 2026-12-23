//! Opens the browser from an AppImage. The opener plugin passes on the AppImage's libraries, with
//! which the browser, or the script that finds it, may not start.

use backyard_core::app_image::AppImage;
use std::process::{Command, Stdio};

/// Part of every Linux desktop.
const OPEN_COMMAND: &str = "xdg-open";

/// `false` if this isn't an AppImage, or the system has no such command.
pub fn open_from_app_image(url: &str) -> bool {
    let Some(app_image) = AppImage::running() else {
        return false;
    };
    let mut command = Command::new(OPEN_COMMAND);
    app_image.restore_environment(&mut command);
    let started = command
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    let Ok(mut opening) = started else {
        return false;
    };
    // Can last as long as the browser. Someone has to wait for it, or it stays as a dead process.
    std::thread::spawn(move || opening.wait());
    true
}
