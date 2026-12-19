//! The tray icon: connection status, open the dashboard, quit.

use backyard_core::connection::ConnectionStatus;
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

        let mut builder = TrayIconBuilder::with_id("main")
            .tooltip(tooltip(ConnectionStatus::Offline))
            .menu(&menu)
            .on_menu_event(|app, event| match event.id.as_ref() {
                "open" => crate::show_dashboard(app),
                "quit" => app.exit(0),
                _ => {}
            });
        if let Some(icon) = app.default_window_icon() {
            builder = builder.icon(icon.clone());
        }
        Ok(Self {
            icon: builder.build(app)?,
            status,
        })
    }

    pub fn show(&self, status: ConnectionStatus) -> tauri::Result<()> {
        self.status.set_text(label(status))?;
        self.icon.set_tooltip(Some(tooltip(status)))
    }
}

fn label(status: ConnectionStatus) -> String {
    format!("● {}", status.label())
}

fn tooltip(status: ConnectionStatus) -> String {
    format!("backyard-ci: {}", status.label())
}
