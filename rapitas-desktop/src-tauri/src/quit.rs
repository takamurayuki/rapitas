//! quit
//!
//! What the tray's Quit does: which build runs which steps, in what order, and
//! that a dev-build quit cannot run twice. Not responsible for how the dev
//! stack is stopped — that stays in `scripts/dev.js --stop` (ADR-0010); the
//! real effects (HTTP, dialog, process, log) are in `quit::system`.

mod system;
#[cfg(test)]
mod system_tests;
#[cfg(test)]
mod tests;
#[cfg(windows)]
mod wmi;
#[cfg(all(test, windows))]
mod wmi_tests;

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

/// How long Quit waits for `dev.js --stop`, which has its own 30 s budget
/// (`STOP_KILL_BUDGET_MS` in dev-stop.cjs) on top of node's startup.
pub(crate) const STOP_TIMEOUT: Duration = Duration::from_secs(45);
const STOP_POLL: Duration = Duration::from_millis(200);

pub(crate) const BUSY_MESSAGE: &str = "自動実行またはエージェントが実行中です。\
終了すると、実行中のエージェントやテストが停止します。終了しますか？";
pub(crate) const UNKNOWN_MESSAGE: &str = "実行状態を確認できません（状態不明）。\
終了すると、実行中のエージェントやテストが停止する可能性があります。終了しますか？";

/// Which Quit this build performs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Mode {
    /// Release: terminals, backend sidecar, exit.
    Release,
    /// Windows debug: confirm if needed, then `dev.js --stop`.
    DevStop,
    /// Other debug builds: terminals and exit only (dev-stop is Windows-only).
    Plain,
}

/// Whether work is in progress, as far as the backend could tell.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Activity {
    Idle,
    Busy,
    /// Any part could not be read; never treated as idle.
    Unknown,
}

/// How `dev.js --stop` ended, as seen from here.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum StopOutcome {
    Succeeded,
    Failed(String),
    /// Still running at the limit; it is left running.
    TimedOut,
}

/// What one press of Quit led to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum QuitResult {
    Exited,
    Cancelled,
    AlreadyRunning,
}

/// The effects Quit needs, replaceable in tests.
pub(crate) trait QuitDeps {
    fn read_activity(&self) -> Activity;
    /// True only when the user explicitly chose to quit.
    fn confirm(&self, message: &str) -> bool;
    fn kill_terminals(&self);
    fn kill_backend(&self);
    fn run_dev_stop(&self) -> StopOutcome;
    fn record(&self, message: &str);
    fn exit(&self);
}

/// Admits one dev-build quit at a time.
pub(crate) struct QuitGate(AtomicBool);

impl QuitGate {
    pub(crate) const fn new() -> Self {
        Self(AtomicBool::new(false))
    }

    /// `None` while another quit holds the gate. Dropping the ticket reopens it.
    fn try_enter(&self) -> Option<QuitTicket<'_>> {
        // `then`, not `then_some`: an eagerly built ticket would reopen on drop.
        (!self.0.swap(true, Ordering::SeqCst)).then(|| QuitTicket(self))
    }
}

struct QuitTicket<'a>(&'a QuitGate);

impl Drop for QuitTicket<'_> {
    fn drop(&mut self) {
        self.0 .0.store(false, Ordering::SeqCst);
    }
}

/// Pick the mode from the build flavour and the OS.
pub(crate) fn mode_for(release: bool, windows: bool) -> Mode {
    match (release, windows) {
        (true, _) => Mode::Release,
        (false, true) => Mode::DevStop,
        (false, false) => Mode::Plain,
    }
}

/// Run one press of Quit.
pub(crate) fn handle_quit(gate: &QuitGate, mode: Mode, deps: &dyn QuitDeps) -> QuitResult {
    match mode {
        Mode::Release => {
            deps.kill_terminals();
            deps.kill_backend();
        }
        Mode::Plain => deps.kill_terminals(),
        Mode::DevStop => {
            let Some(ticket) = gate.try_enter() else {
                return QuitResult::AlreadyRunning;
            };
            let question = match deps.read_activity() {
                Activity::Idle => None,
                Activity::Busy => Some(BUSY_MESSAGE),
                Activity::Unknown => Some(UNKNOWN_MESSAGE),
            };
            // Nothing, terminals included, may be stopped before this answer.
            if question.is_some_and(|message| !deps.confirm(message)) {
                return QuitResult::Cancelled;
            }
            // The app is on its way out: the gate stays closed for good.
            std::mem::forget(ticket);
            deps.kill_terminals();
            match deps.run_dev_stop() {
                StopOutcome::Succeeded => deps.record("dev stop succeeded"),
                StopOutcome::Failed(why) => deps.record(&format!(
                    "dev stop failed ({why}); processes may still be running"
                )),
                StopOutcome::TimedOut => deps.record(&format!(
                    "dev stop timed out after {STOP_TIMEOUT:?}; left running"
                )),
            }
        }
    }
    deps.exit();
    QuitResult::Exited
}

/// Wait for the stop process without ever killing it.
///
/// `poll` yields `None` while it runs and `Some(exit code)` once it has ended;
/// the inner `None` means it ended without a code.
pub(crate) fn wait_for_exit(
    mut poll: impl FnMut() -> std::io::Result<Option<Option<i32>>>,
    elapsed: impl Fn() -> Duration,
    sleep: impl Fn(Duration),
    timeout: Duration,
) -> StopOutcome {
    loop {
        match poll() {
            Ok(Some(Some(0))) => return StopOutcome::Succeeded,
            Ok(Some(Some(code))) => return StopOutcome::Failed(format!("exit code {code}")),
            Ok(Some(None)) => return StopOutcome::Failed("ended without an exit code".into()),
            Err(e) => return StopOutcome::Failed(format!("wait failed: {e}")),
            Ok(None) if elapsed() >= timeout => return StopOutcome::TimedOut,
            Ok(None) => sleep(STOP_POLL),
        }
    }
}

/// Entry point for the tray's "quit" item.
pub fn request_quit(app: &tauri::AppHandle) {
    static GATE: QuitGate = QuitGate::new();

    let mode = mode_for(!cfg!(debug_assertions), cfg!(windows));
    let deps = system::SystemDeps::new(app.clone());
    if mode == Mode::DevStop {
        // The dialog and the wait would freeze every window on the event loop.
        std::thread::spawn(move || handle_quit(&GATE, mode, &deps));
    } else {
        handle_quit(&GATE, mode, &deps);
    }
}
