//! The system's window that asks where to save a file.

use backyard_core::private_file;
use rfd::{AsyncFileDialog, FileHandle};
use tauri::async_runtime::spawn_blocking;
use tauri::WebviewWindow;
use tokio::sync::oneshot;

/// Saves `text` where the user wants it. Returns the name of the file, or nothing if the user
/// cancelled.
pub async fn save_text(
    window: WebviewWindow,
    suggested_name: String,
    text: String,
) -> Result<Option<String>, String> {
    let Some(file) = ask_where_to_save(window, suggested_name).await? else {
        return Ok(None);
    };
    let name = file.file_name();
    // The disk can be slow, and the jobs need the threads that wait for nothing.
    spawn_blocking(move || private_file::save_text(file.path(), &text))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    Ok(Some(name))
}

async fn ask_where_to_save(
    window: WebviewWindow,
    suggested_name: String,
) -> Result<Option<FileHandle>, String> {
    let (opened, answer) = oneshot::channel();
    let parent = window.clone();
    // macOS and GTK only open windows on the main thread. The answer is awaited here, because
    // the app stands still for as long as that thread waits.
    window
        .run_on_main_thread(move || {
            let answer = AsyncFileDialog::new()
                .set_parent(&parent)
                .set_file_name(suggested_name)
                .add_filter("Text", &["txt"])
                .save_file();
            let _ = opened.send(answer);
        })
        .map_err(|e| e.to_string())?;
    Ok(answer.await.map_err(|e| e.to_string())?.await)
}
