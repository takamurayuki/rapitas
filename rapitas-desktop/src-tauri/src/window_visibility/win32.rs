//! window_visibility::win32
//!
//! Reads a window's state and the windows above it, straight from Win32 so the
//! watch thread needs no round trip through the event loop. The decisions are
//! the parent module's.

use winapi::shared::minwindef::{DWORD, FALSE};
use winapi::shared::windef::{HWND, RECT};
use winapi::um::dwmapi::DwmGetWindowAttribute;
use winapi::um::processthreadsapi::GetCurrentProcessId;
use winapi::um::winuser::{
    GetMonitorInfoW, GetWindow, GetWindowLongW, GetWindowRgnBox, GetWindowThreadProcessId,
    IsIconic, IsWindow, IsWindowVisible, IsZoomed, MonitorFromWindow, GWL_EXSTYLE, GW_HWNDPREV,
    MONITORINFO, MONITOR_DEFAULTTONEAREST, WS_EX_LAYERED, WS_EX_NOREDIRECTIONBITMAP, WS_EX_TOPMOST,
    WS_EX_TRANSPARENT,
};

use super::{clip_to, counts_as_occluder, decide_hidden, is_fully_covered, OccluderAttrs, Rect};

// DWMWINDOWATTRIBUTE values (dwmapi.h).
const DWMWA_EXTENDED_FRAME_BOUNDS: DWORD = 9;
const DWMWA_CLOAKED: DWORD = 14;

/// Above this many windows the walk gives up and reports no coverage; the
/// z-order can change under it, so it must not be able to run for ever.
const MAX_ABOVE: usize = 2000;

fn to_rect(r: RECT) -> Rect {
    Rect {
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
    }
}

const EMPTY: RECT = RECT {
    left: 0,
    top: 0,
    right: 0,
    bottom: 0,
};

/// `GetWindowRect` is not used: it includes the invisible resize border and
/// would count more as covered than is drawn.
fn frame(hwnd: HWND) -> Option<Rect> {
    let mut r = EMPTY;
    // SAFETY: writes at most the size passed into the RECT it is given.
    let result = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut r as *mut RECT).cast(),
            std::mem::size_of::<RECT>() as DWORD,
        )
    };
    (result == 0).then(|| to_rect(r))
}

fn cloaked(hwnd: HWND) -> bool {
    let mut value: DWORD = 0;
    // SAFETY: writes at most the size passed into the DWORD it is given.
    let result = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            (&mut value as *mut DWORD).cast(),
            std::mem::size_of::<DWORD>() as DWORD,
        )
    };
    result == 0 && value != 0
}

fn attrs(hwnd: HWND) -> OccluderAttrs {
    let mut process: DWORD = 0;
    let mut region = EMPTY;
    // SAFETY: plain queries; a window destroyed meanwhile makes them return 0.
    let (ex_style, has_region, visible, minimized, own_process) = unsafe {
        GetWindowThreadProcessId(hwnd, &mut process);
        (
            GetWindowLongW(hwnd, GWL_EXSTYLE) as DWORD,
            // 0 (ERROR) is the answer for a window without a region.
            GetWindowRgnBox(hwnd, &mut region) != 0,
            IsWindowVisible(hwnd) != FALSE,
            IsIconic(hwnd) != FALSE,
            process == GetCurrentProcessId(),
        )
    };
    OccluderAttrs {
        own_process,
        visible,
        minimized,
        cloaked: cloaked(hwnd),
        layered: ex_style & WS_EX_LAYERED != 0,
        transparent: ex_style & WS_EX_TRANSPARENT != 0,
        topmost: ex_style & WS_EX_TOPMOST != 0,
        no_redirection_bitmap: ex_style & WS_EX_NOREDIRECTIONBITMAP != 0,
        has_region,
        frame: frame(hwnd),
    }
}

/// Frames of the windows above `hwnd` that hide what is under them.
fn occluders_above(hwnd: HWND) -> Option<Vec<Rect>> {
    let mut found = Vec::new();
    // SAFETY: GetWindow only reads the z-order.
    let mut above = unsafe { GetWindow(hwnd, GW_HWNDPREV) };
    let mut seen = 0;
    while !above.is_null() {
        seen += 1;
        if seen > MAX_ABOVE {
            return None;
        }
        // Most top-level windows are invisible; skip the costlier queries.
        // SAFETY: a plain query on a window handle.
        if unsafe { IsWindowVisible(above) } != FALSE {
            let attrs = attrs(above);
            if counts_as_occluder(&attrs) {
                found.extend(attrs.frame);
            }
        }
        // SAFETY: as above.
        above = unsafe { GetWindow(above, GW_HWNDPREV) };
    }
    Some(found)
}

/// The monitor's work area while the window is maximised, else nothing.
fn maximized_work_area(hwnd: isize) -> Option<Rect> {
    let hwnd = hwnd as HWND;
    let mut info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as DWORD,
        rcMonitor: EMPTY,
        rcWork: EMPTY,
        dwFlags: 0,
    };
    // SAFETY: `info` has its size set, as GetMonitorInfoW requires.
    let ok = unsafe {
        IsZoomed(hwnd) != FALSE
            && GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), &mut info)
                != FALSE
    };
    ok.then(|| to_rect(info.rcWork))
}

/// Whether the window is unseen. A handle that is no window any more cannot
/// be judged and counts as shown.
fn is_hidden(hwnd: isize, work_area: Option<Rect>) -> bool {
    let hwnd = hwnd as HWND;
    // SAFETY: plain queries; IsWindow accepts any value.
    let (exists, shown, minimized) = unsafe {
        (
            IsWindow(hwnd) != FALSE,
            IsWindowVisible(hwnd) != FALSE,
            IsIconic(hwnd) != FALSE,
        )
    };
    if !exists {
        return false;
    }
    // Cloaked: on another virtual desktop.
    let visible = shown && !cloaked(hwnd);
    let covered = visible
        && !minimized
        && frame(hwnd).is_some_and(|target| {
            occluders_above(hwnd)
                .is_some_and(|above| is_fully_covered(clip_to(target, work_area), &above))
        });
    decide_hidden(visible, minimized, covered)
}

/// Whether each watched window is unseen, in the order given. `main`
/// maximised clips ラピ's window too, which is laid over it.
pub fn observe(targets: &[(&'static str, isize)]) -> Vec<(&'static str, bool)> {
    let work_area = targets
        .iter()
        .find(|(label, _)| *label == "main")
        .and_then(|(_, hwnd)| maximized_work_area(*hwnd));
    targets
        .iter()
        .map(|(label, hwnd)| (*label, is_hidden(*hwnd, work_area)))
        .collect()
}
