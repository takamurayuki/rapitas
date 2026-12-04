//! window_visibility
//!
//! Whether `main` and ラピ's window can be seen — hidden, minimised, or fully
//! covered by other windows — told to each window's own page. WebView2's
//! occlusion handling is disabled (see `app_setup`), so the page cannot tell
//! by itself. Never shows or hides a window: showing one takes the focus.
//!
//! One thread is the only writer: it judges every `POLL` (other apps' windows
//! moving raise no Tauri event) and when `request_refresh` wakes it, and sends
//! changes only. Anything that cannot be read counts as shown.

use std::collections::HashMap;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::{Emitter, Manager};

#[cfg(target_os = "windows")]
mod win32;

/// Sent to a window when its verdict changes. Mirrors `VISIBILITY_EVENT` in
/// `window-visibility.ts`.
pub const VISIBILITY_EVENT: &str = "app://visibility";

/// The windows judged. `main` first: its maximised state clips both.
const WATCHED: [&str; 2] = ["main", crate::rapi_float::RAPI_FLOAT_LABEL];

/// How often the windows are re-read without being asked.
const POLL: Duration = Duration::from_millis(500);

/// How long a wake-up waits for the rest of its burst (a drag sends many).
const COALESCE: Duration = Duration::from_millis(50);

/// A screen rectangle in physical pixels; `right` and `bottom` are exclusive.
#[cfg(any(windows, test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

#[cfg(any(windows, test))]
impl Rect {
    fn is_empty(&self) -> bool {
        self.left >= self.right || self.top >= self.bottom
    }

    fn intersection(&self, other: &Rect) -> Rect {
        Rect {
            left: self.left.max(other.left),
            top: self.top.max(other.top),
            right: self.right.min(other.right),
            bottom: self.bottom.min(other.bottom),
        }
    }

    /// What is left of `self` once `other` is taken out: up to four pieces.
    fn minus(&self, other: &Rect) -> impl Iterator<Item = Rect> {
        let cut = self.intersection(other);
        let pieces = if cut.is_empty() {
            [Some(*self), None, None, None]
        } else {
            [
                // Above and below span the full width; left and right only
                // the cut's height, so no piece overlaps another.
                Some(Rect {
                    bottom: cut.top,
                    ..*self
                }),
                Some(Rect {
                    top: cut.bottom,
                    ..*self
                }),
                Some(Rect {
                    left: self.left,
                    right: cut.left,
                    ..cut
                }),
                Some(Rect {
                    left: cut.right,
                    right: self.right,
                    ..cut
                }),
            ]
        };
        pieces.into_iter().flatten().filter(|r| !r.is_empty())
    }
}

/// What is known of a window lying above a watched one.
#[cfg(any(windows, test))]
#[derive(Debug, Clone, Copy)]
pub struct OccluderAttrs {
    pub own_process: bool,
    pub visible: bool,
    pub minimized: bool,
    pub cloaked: bool,
    pub layered: bool,
    pub transparent: bool,
    pub topmost: bool,
    pub no_redirection_bitmap: bool,
    pub has_region: bool,
    /// The frame DWM draws, without the invisible resize border.
    pub frame: Option<Rect>,
}

/// Whether a window hides what is under its frame. In doubt it does not: the
/// error is then a window that keeps animating, not a frozen visible one.
#[cfg(any(windows, test))]
pub fn counts_as_occluder(attrs: &OccluderAttrs) -> bool {
    // Our own: ラピ's transparent window always lies over main.
    !attrs.own_process
        && attrs.visible
        && !attrs.minimized
        && !attrs.cloaked
        && !attrs.layered
        && !attrs.transparent
        // The usual make-up of a see-through full-screen overlay.
        && !(attrs.topmost && attrs.no_redirection_bitmap)
        && !attrs.has_region
        && attrs.frame.is_some()
}

/// Whether the occluders together leave nothing of the target visible.
/// An empty target cannot be judged and counts as not covered.
#[cfg(any(windows, test))]
pub fn is_fully_covered(target: Rect, occluders: &[Rect]) -> bool {
    if target.is_empty() {
        return false;
    }
    let mut left_over = vec![target];
    for occluder in occluders {
        left_over = left_over.iter().flat_map(|r| r.minus(occluder)).collect();
        if left_over.is_empty() {
            return true;
        }
    }
    false
}

/// The target within the work area. A maximised borderless window overhangs
/// its monitor, and that strip could never be covered.
#[cfg(any(windows, test))]
pub fn clip_to(target: Rect, work_area: Option<Rect>) -> Rect {
    work_area.map_or(target, |area| target.intersection(&area))
}

/// Whether a window with these readings is unseen.
pub fn decide_hidden(visible: bool, minimized: bool, covered: bool) -> bool {
    !visible || minimized || covered
}

/// Store a verdict; true when it is the window's first or differs from the last.
pub fn record_change(last: &mut HashMap<String, bool>, label: &str, hidden: bool) -> bool {
    last.insert(label.to_string(), hidden) != Some(hidden)
}

/// The event payload and the command's answer.
#[derive(Debug, Clone, Serialize)]
pub struct VisibilityPayload {
    pub label: String,
    pub hidden: bool,
}

/// The last verdicts, and the way to wake the watch thread.
#[derive(Default)]
pub struct WindowVisibilityState {
    last: Mutex<HashMap<String, bool>>,
    wake: Mutex<Option<Sender<()>>>,
}

impl WindowVisibilityState {
    /// A window's last verdict; one never judged reads as shown.
    fn payload(&self, label: &str) -> VisibilityPayload {
        let hidden = self
            .last
            .lock()
            .ok()
            .and_then(|last| last.get(label).copied())
            .unwrap_or(false);
        VisibilityPayload {
            label: label.to_string(),
            hidden,
        }
    }
}

/// Tauri command: the calling window's current verdict, for a page that has
/// just loaded or may have missed an event.
#[tauri::command]
pub fn get_window_visibility(
    window: tauri::Window,
    state: tauri::State<'_, WindowVisibilityState>,
) -> VisibilityPayload {
    state.payload(window.label())
}

/// Ask for a judgement now rather than at the next poll.
pub fn request_refresh(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<WindowVisibilityState>() {
        if let Ok(wake) = state.wake.lock() {
            if let Some(sender) = wake.as_ref() {
                // A closed channel means the watch is gone; nothing to wake.
                let _ = sender.send(());
            }
        }
    }
}

#[cfg(target_os = "windows")]
type Target = isize;
#[cfg(not(target_os = "windows"))]
type Target = tauri::Window;

#[cfg(target_os = "windows")]
fn target_of(window: tauri::Window) -> Option<Target> {
    window.hwnd().ok().map(|raw| raw.0 as isize)
}
#[cfg(not(target_os = "windows"))]
fn target_of(window: tauri::Window) -> Option<Target> {
    Some(window)
}

#[cfg(target_os = "windows")]
use win32::observe;

// No coverage test off Windows: only hidden and minimised are known.
#[cfg(not(target_os = "windows"))]
fn observe(targets: &[(&'static str, Target)]) -> Vec<(&'static str, bool)> {
    targets
        .iter()
        .map(|(label, window)| {
            let visible = window.is_visible().unwrap_or(true);
            let minimized = window.is_minimized().unwrap_or(false);
            (*label, decide_hidden(visible, minimized, false))
        })
        .collect()
}

/// Start the watch. Called once from setup, after ラピ's window is built; a
/// window that failed to build is left out.
pub fn start(app: &tauri::AppHandle) {
    let targets: Vec<(&'static str, Target)> = WATCHED
        .iter()
        .filter_map(|&label| Some((label, target_of(app.get_window(label)?)?)))
        .collect();
    let Some(state) = app.try_state::<WindowVisibilityState>() else {
        return;
    };
    let (sender, receiver) = mpsc::channel();
    if let Ok(mut wake) = state.wake.lock() {
        *wake = Some(sender);
    }
    let app = app.clone();
    std::thread::spawn(move || watch(app, targets, receiver));
}

fn watch(app: tauri::AppHandle, targets: Vec<(&'static str, Target)>, wake: Receiver<()>) {
    loop {
        match wake.recv_timeout(POLL) {
            Ok(()) => {
                std::thread::sleep(COALESCE);
                while wake.try_recv().is_ok() {}
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return,
        }
        let Some(state) = app.try_state::<WindowVisibilityState>() else {
            return;
        };
        for (label, hidden) in observe(&targets) {
            // The lock ends here: it is never held across a window call.
            let changed = state
                .last
                .lock()
                .is_ok_and(|mut last| record_change(&mut last, label, hidden));
            if changed {
                let payload = VisibilityPayload {
                    label: label.to_string(),
                    hidden,
                };
                let _ = app.emit_to(label, VISIBILITY_EVENT, payload);
            }
        }
    }
}

#[cfg(test)]
mod tests;
