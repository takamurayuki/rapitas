//! app_window_events
//!
//! The app-wide window event handler: close-to-tray, keeping ラピ's window on
//! main, and waking the visibility watch. Not responsible for judging whether
//! a window can be seen — see `window_visibility`.

use tauri::{Emitter, Manager};

/// Handle one window event, for every window of the app.
///
/// # Arguments
/// * `window` - The window the event belongs to / 対象ウィンドウ
/// * `event` - What happened to it / 発生したイベント
pub fn handle(window: &tauri::Window, event: &tauri::WindowEvent) {
    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
        if window.label() == "main" {
            // Hide the main window to the system tray instead of closing.
            api.prevent_close();
            let _ = window.hide();
            let _ = window.emit("rapitas:window-hide", ());
            crate::window_visibility::request_refresh(window.app_handle());
            println!("[Tray] Window hidden to system tray");
        } else if window.label() == crate::rapi_float::RAPI_FLOAT_LABEL {
            // Alt+F4 with her focused would otherwise destroy her for
            // the rest of the session; the main window decides when
            // she is shown.
            api.prevent_close();
        } else if window.label() == "pomodoro-float" {
            // Hide instead of destroy: recreating this webview after a
            // real close renders all-white on this WebView2 build, so
            // the window lives hidden for the app's lifetime and the
            // task detail entry point just show()s it again.
            api.prevent_close();
            let _ = window.hide();
            let _ = window.emit("pomodoro-float://visibility-changed", false);
        }
    }
    // She is laid over main's client area, so she moves with it.
    if matches!(
        event,
        tauri::WindowEvent::Moved(_)
            | tauri::WindowEvent::Resized(_)
            | tauri::WindowEvent::ScaleFactorChanged { .. }
    ) && window.label() == "main"
    {
        crate::rapi_float::follow_main(window.app_handle());
    }
    // Only a hint that main may have been minimised, restored or moved: the
    // watch thread is the one that judges and sends (quick-capture and toast
    // focus churn must not affect it).
    if matches!(
        event,
        tauri::WindowEvent::Focused(_)
            | tauri::WindowEvent::Moved(_)
            | tauri::WindowEvent::Resized(_)
            | tauri::WindowEvent::ScaleFactorChanged { .. }
    ) && window.label() == "main"
    {
        crate::window_visibility::request_refresh(window.app_handle());
    }
}
