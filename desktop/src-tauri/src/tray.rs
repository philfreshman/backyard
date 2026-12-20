//! The tray icon: connection status, open the dashboard, quit.

use backyard_core::connection::ConnectionStatus;
use backyard_core::tray_icon;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::{AppHandle, Wry};

pub struct Tray {
    icon: TrayIcon,
    status: MenuItem<Wry>,
}

impl Tray {
    pub fn build(app: &AppHandle) -> tauri::Result<Self> {
        let status = MenuItem::with_id(
            app,
            "status",
            label(ConnectionStatus::Offline),
            false,
            None::<&str>,
        )?;
        let open = MenuItem::with_id(app, "open", "Open dashboard", true, None::<&str>)?;
        let quit = MenuItem::with_id(app, "quit", "Quit backyard-ci", true, None::<&str>)?;
        let separator = PredefinedMenuItem::separator(app)?;
        let menu = Menu::with_items(app, &[&status, &open, &separator, &quit])?;

        let icon = TrayIconBuilder::with_id("main")
            .tooltip(tooltip(ConnectionStatus::Offline))
            .menu(&menu)
            .on_menu_event(|app, event| match event.id.as_ref() {
                "open" => crate::show_dashboard(app),
                "quit" => app.exit(0),
                _ => {}
            })
            .build(app)?;
        set_icon(&icon, ConnectionStatus::Offline)?;
        Ok(Self { icon, status })
    }

    pub fn show(&self, status: ConnectionStatus) -> tauri::Result<()> {
        self.status.set_text(label(status))?;
        set_icon(&self.icon, status)?;
        self.icon.set_tooltip(Some(tooltip(status)))
    }
}

/// Goes past Tauri's own icon methods because they have no way to say that the image has two
/// pixels per point; macOS would draw it too large.
#[cfg(target_os = "macos")]
fn set_icon(tray: &TrayIcon, status: ConnectionStatus) -> tauri::Result<()> {
    let image = tray_icon::draw(status, tray_icon::TEMPLATE_INK);
    let icon = ::tray_icon::Icon::from_rgba_with_scale(
        image.rgba,
        image.width,
        image.height,
        tray_icon::PIXELS_PER_POINT,
    )?;
    tray.with_inner_tray_icon(|tray| tray.set_icon_templated(Some(icon)))??;
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn set_icon(tray: &TrayIcon, status: ConnectionStatus) -> tauri::Result<()> {
    let image = tray_icon::draw(status, tray_icon::PROMPT_INK);
    let icon = tauri::image::Image::new_owned(image.rgba, image.width, image.height);
    tray.set_icon(Some(icon))
}

fn label(status: ConnectionStatus) -> String {
    format!("● {}", status.label())
}

fn tooltip(status: ConnectionStatus) -> String {
    format!("backyard-ci: {}", status.label())
}
