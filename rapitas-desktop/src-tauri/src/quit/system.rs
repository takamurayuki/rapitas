//! quit::system
//!
//! The real effects behind `QuitDeps`: reading the backend's activity, the
//! confirmation dialog, running `dev.js --stop` and recording the result. Not
//! responsible for when each happens — see `quit`.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use super::{wait_for_exit, Activity, QuitDeps, StopOutcome, STOP_TIMEOUT};

const BACKEND_PORT: u16 = 3001;
/// This crate's directory at build time. Only dev builds use it, so it is the
/// checkout the running app was started from.
const MANIFEST_DIR: &str = env!("CARGO_MANIFEST_DIR");

#[cfg(windows)]
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
#[cfg(windows)]
pub(super) const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
pub(super) const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;

/// `None` while the stop runs, then its exit code (`wait_for_exit`'s input).
pub(super) type Poll = Box<dyn FnMut() -> std::io::Result<Option<Option<i32>>>>;

/// Effects against the running app and machine.
pub(super) struct SystemDeps {
    app: tauri::AppHandle,
}

impl SystemDeps {
    pub(super) fn new(app: tauri::AppHandle) -> Self {
        Self { app }
    }
}

impl QuitDeps for SystemDeps {
    fn read_activity(&self) -> Activity {
        activity_from(fetch_activity(), |note| self.record(note))
    }

    fn confirm(&self, message: &str) -> bool {
        ask(message)
    }

    fn kill_terminals(&self) {
        crate::terminal::kill_all(&self.app);
    }

    fn kill_backend(&self) {
        // The `release` module only exists in release builds.
        #[cfg(not(debug_assertions))]
        crate::release::kill_backend(&self.app);
    }

    fn run_dev_stop(&self) -> StopOutcome {
        let (poll, started_as) = match spawn_stop(&mut |note| self.record(note)) {
            Ok(started) => started,
            Err(e) => return StopOutcome::Failed(format!("could not start the dev stop: {e}")),
        };
        self.record(&format!(
            "dev stop started: {started_as}, cwd {}",
            desktop_dir(Path::new(MANIFEST_DIR)).display()
        ));
        let started = Instant::now();
        wait_for_exit(poll, || started.elapsed(), std::thread::sleep, STOP_TIMEOUT)
    }

    fn record(&self, message: &str) {
        // Not `eprintln!`: it panics once `tauri dev` has closed the pipe, which
        // the stop itself can cause, and the app would then never exit.
        let _ = writeln!(std::io::stderr(), "[Quit] {message}");
        let logs = desktop_dir(Path::new(MANIFEST_DIR))
            .join(".data")
            .join("logs");
        if let Err(e) = append_log(&logs.join("quit.log"), message) {
            let _ = writeln!(std::io::stderr(), "[Quit] log write failed: {e}");
        }
    }

    fn exit(&self) {
        self.app.exit(0);
    }
}

fn fetch_activity() -> std::io::Result<String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], BACKEND_PORT));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(2))?;
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    stream.set_write_timeout(Some(Duration::from_secs(5)))?;
    stream.write_all(
        b"GET /workflow/auto-run-activity HTTP/1.0\r\nHost: 127.0.0.1:3001\r\nConnection: close\r\n\r\n",
    )?;
    let mut response = String::new();
    stream.read_to_string(&mut response)?;
    Ok(response)
}

/// A read that failed outright is `Unknown`, with the reason recorded.
pub(super) fn activity_from(
    fetched: std::io::Result<String>,
    mut record: impl FnMut(&str),
) -> Activity {
    match fetched {
        Ok(response) => parse_activity(&response),
        Err(e) => {
            record(&format!("activity read failed: {e}"));
            Activity::Unknown
        }
    }
}

/// Read the raw HTTP response of `GET /workflow/auto-run-activity`.
///
/// Anything short of a 200 with all three fields is `Unknown`, even when the
/// fields that did arrive show work in progress.
pub(super) fn parse_activity(response: &str) -> Activity {
    let Some((head, body)) = response.split_once("\r\n\r\n") else {
        return Activity::Unknown;
    };
    if head.split_whitespace().nth(1) != Some("200") {
        return Activity::Unknown;
    }
    let Ok(json) = serde_json::from_str::<serde_json::Value>(body) else {
        return Activity::Unknown;
    };
    let count = |key: &str| json.get(key).and_then(serde_json::Value::as_u64);
    let degraded = json
        .get("activeExecutionsDegraded")
        .and_then(serde_json::Value::as_bool);
    match (
        count("runningAutoRuns"),
        count("activeExecutions"),
        degraded,
    ) {
        (Some(0), Some(0), Some(false)) => Activity::Idle,
        (Some(_), Some(_), Some(false)) => Activity::Busy,
        _ => Activity::Unknown,
    }
}

/// `rapitas-desktop`, the parent of the crate directory.
fn desktop_dir(manifest_dir: &Path) -> &Path {
    manifest_dir.parent().unwrap_or(manifest_dir)
}

/// `node <rapitas-desktop>/scripts/dev.js --stop`, with no pipe back to the app.
pub(super) fn stop_command(manifest_dir: &Path) -> Command {
    let desktop = desktop_dir(manifest_dir);
    let mut command = Command::new("node");
    command
        .arg(desktop.join("scripts").join("dev.js"))
        .arg("--stop")
        .current_dir(desktop)
        // A pipe would break when the app exits before the stop has finished.
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    command
}

/// A running stop: how to watch it, and how it was started (for the log).
type Started = (Poll, String);

fn poll_child(mut child: Child) -> Poll {
    Box::new(move || child.try_wait().map(|status| status.map(|s| s.code())))
}

/// Start the stop process where it survives `tauri dev` and the app.
#[cfg(windows)]
fn spawn_stop(record: &mut dyn FnMut(&str)) -> std::io::Result<Started> {
    use std::os::windows::process::CommandExt;

    let manifest = Path::new(MANIFEST_DIR);
    launch_stop(
        |flags| {
            let mut command = stop_command(manifest);
            let child = command.creation_flags(flags).spawn()?;
            let how = format!("direct, pid {}, command {command:?}", child.id());
            Ok((poll_child(child), how))
        },
        || start_via_wmi(desktop_dir(manifest)),
        record,
    )
}

#[cfg(not(windows))]
fn spawn_stop(_record: &mut dyn FnMut(&str)) -> std::io::Result<Started> {
    let child = stop_command(Path::new(MANIFEST_DIR)).spawn()?;
    let how = format!("direct, pid {}", child.id());
    Ok((poll_child(child), how))
}

/// Start outside the job: directly with breakaway, or through WMI when the job
/// refuses it. Never inside the job, where `tauri dev` ending would cut the
/// stop short. Each route is tried once.
#[cfg(windows)]
pub(super) fn launch_stop<T>(
    direct: impl FnOnce(u32) -> std::io::Result<T>,
    wmi: impl FnOnce() -> std::io::Result<T>,
    mut record: impl FnMut(&str),
) -> std::io::Result<T> {
    const ERROR_ACCESS_DENIED: i32 = 5;
    let flags = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB;
    match direct(flags) {
        Err(e) if e.raw_os_error() == Some(ERROR_ACCESS_DENIED) => {
            record("job breakaway denied; starting the dev stop through WMI");
            wmi()
        }
        result => result,
    }
}

/// WMI passes on neither our `PATH` nor our directory, so both are explicit.
#[cfg(windows)]
fn start_via_wmi(desktop: &Path) -> std::io::Result<Started> {
    use super::wmi::{create_via_wmi, find_node, poll_pid, wmi_command_line};
    use std::io::Error;

    let path = std::env::var_os("PATH").unwrap_or_default();
    let node = find_node(&path, |file| file.is_file())
        .ok_or_else(|| Error::other("node.exe is not on PATH"))?;
    let line = wmi_command_line(&node, desktop);
    let pid =
        create_via_wmi(&line, desktop).map_err(|e| Error::other(format!("{e}; command {line}")))?;
    let poll = poll_pid(pid)
        .map_err(|e| Error::other(format!("pid {pid} started but cannot be watched: {e}")))?;
    Ok((poll, format!("wmi, pid {pid}, command {line}")))
}

/// OK / Cancel dialog; anything but OK (including failure to show) cancels.
#[cfg(windows)]
fn ask(message: &str) -> bool {
    use winapi::um::winuser::{
        MessageBoxW, IDOK, MB_DEFBUTTON2, MB_ICONWARNING, MB_OKCANCEL, MB_SETFOREGROUND, MB_TOPMOST,
    };

    let wide = |s: &str| -> Vec<u16> { s.encode_utf16().chain(Some(0)).collect() };
    let (text, title) = (wide(message), wide("Rapitas の終了"));
    // SAFETY: both buffers are NUL-terminated and outlive the call; a null
    // owner window is allowed.
    let answer = unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            title.as_ptr(),
            MB_OKCANCEL | MB_ICONWARNING | MB_DEFBUTTON2 | MB_SETFOREGROUND | MB_TOPMOST,
        )
    };
    answer == IDOK
}

/// Unreachable in practice: only Windows builds confirm (`Mode::DevStop`).
#[cfg(not(windows))]
fn ask(_message: &str) -> bool {
    false
}

/// Append one line, stamped with Unix seconds, creating the directory.
pub(super) fn append_log(file: &Path, message: &str) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default();
    let mut out = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(file)?;
    writeln!(out, "{seconds} {message}")
}
