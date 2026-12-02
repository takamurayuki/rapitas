//! app_tray
//!
//! The system tray icon and its menu. Not responsible for what showing the
//! main window involves — see `window_commands`.

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};

use crate::quick_capture::show_quick_capture_window;
use crate::window_commands::show_main_window;

/// Set up the system tray icon and menu.
///
/// # Errors
/// Returns the Tauri error when the menu or the tray icon cannot be built.
pub fn setup(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let show_item = MenuItem::with_id(app, "show", "Show Window", true, None::<&str>)?;
    let capture_item = MenuItem::with_id(app, "capture", "Quick Capture", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &capture_item, &quit_item])?;

    // NOTE: Same purple tile + white glyph as the app icon (operator request),
    // with the glyph enlarged so it reads at tray size.
    let _tray = TrayIconBuilder::with_id(crate::app_icon::TRAY_ID)
        .icon(crate::app_icon::tray_icon_image(app)?)
        .tooltip("Rapitas")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => {
                show_main_window(app);
            }
            "capture" => {
                if let Err(e) = show_quick_capture_window(app) {
                    eprintln!("[Tray] {e}");
                }
            }
            "quit" => {
                // Kill all integrated-terminal PTYs so no shell (and its
                // children) is orphaned when the app exits.
                crate::terminal::kill_all(app);
                #[cfg(not(debug_assertions))]
                crate::release::kill_backend(app);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;
    crate::app_icon::watch_tray_scale(app);

    Ok(())
}
