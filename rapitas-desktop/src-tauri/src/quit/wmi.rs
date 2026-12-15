//! quit::wmi
//!
//! Starting a process outside this app's job through WMI's
//! `Win32_Process.Create`, and waiting for it by PID. Not responsible for when
//! this route is taken — see `system::launch_stop`.
//!
//! Why: cargo's job refuses breakaway, so anything the app spawns itself dies
//! with cargo when `tauri dev` ends. A WMI-created process is not our child and
//! inherits no job — nor our working directory or environment.

use std::ffi::OsStr;
use std::io::{Error, Read};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows::Win32::System::Threading::{
    GetExitCodeProcess, OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_SYNCHRONIZE,
};

use super::system::{Poll, CREATE_NO_WINDOW};
use super::{wait_for_exit, StopOutcome};

/// How long the `Win32_Process.Create` call itself may take.
const CREATE_TIMEOUT: Duration = Duration::from_secs(15);

// Constant text: values arrive through the environment so that no path is ever
// parsed as script. Prints `<ReturnValue> <ProcessId>`.
const SCRIPT: &str = "$ErrorActionPreference = 'Stop'; \
$s = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0}; \
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments \
@{CommandLine=$env:RAPITAS_QUIT_CMD; CurrentDirectory=$env:RAPITAS_QUIT_CWD; \
ProcessStartupInformation=$s}; \
Write-Output ('{0} {1}' -f $r.ReturnValue, $r.ProcessId)";

/// The first absolute `PATH` entry holding `node.exe`.
pub(super) fn find_node(path_var: &OsStr, is_file: impl Fn(&Path) -> bool) -> Option<PathBuf> {
    std::env::split_paths(path_var)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join("node.exe"))
        .find(|file| is_file(file))
}

/// `"<node>" "<desktop>\scripts\dev.js" --stop`.
pub(super) fn wmi_command_line(node: &Path, desktop: &Path) -> String {
    let script = desktop.join("scripts").join("dev.js");
    format!("\"{}\" \"{}\" --stop", node.display(), script.display())
}

/// The PowerShell that asks WMI to create `command_line` in `cwd`.
pub(super) fn wmi_launcher(command_line: &str, cwd: &Path) -> Command {
    let mut command = Command::new("powershell.exe");
    command
        .args(["-NoProfile", "-NonInteractive", "-Command", SCRIPT])
        .env("RAPITAS_QUIT_CMD", command_line)
        .env("RAPITAS_QUIT_CWD", cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);
    command
}

/// The new PID, only for exactly `0 <pid>` with a non-zero PID.
pub(super) fn parse_wmi_result(output: &str) -> Option<u32> {
    match output.split_whitespace().collect::<Vec<_>>()[..] {
        ["0", pid] => pid.parse().ok().filter(|pid| *pid > 0),
        _ => None,
    }
}

/// Create the process through WMI and return its PID.
///
/// A launcher still running at the limit is left running, since it may yet
/// create the process; the caller must not start a second one.
pub(super) fn create_via_wmi(command_line: &str, cwd: &Path) -> std::io::Result<u32> {
    let mut launcher = wmi_launcher(command_line, cwd).spawn()?;
    let started = Instant::now();
    let outcome = wait_for_exit(
        || launcher.try_wait().map(|status| status.map(|s| s.code())),
        || started.elapsed(),
        std::thread::sleep,
        CREATE_TIMEOUT,
    );
    match outcome {
        StopOutcome::Succeeded => {}
        StopOutcome::Failed(why) => return Err(Error::other(format!("WMI launcher: {why}"))),
        StopOutcome::TimedOut => {
            return Err(Error::other(format!(
                "WMI start unconfirmed after {CREATE_TIMEOUT:?}"
            )))
        }
    }
    let mut answer = String::new();
    if let Some(mut stdout) = launcher.stdout.take() {
        stdout.read_to_string(&mut answer)?;
    }
    parse_wmi_result(&answer)
        .ok_or_else(|| Error::other(format!("WMI create refused: {:?}", answer.trim())))
}

/// A process handle that is closed with the poll closure owning it.
struct ProcessHandle(HANDLE);

impl Drop for ProcessHandle {
    fn drop(&mut self) {
        // SAFETY: opened by `poll_pid` and closed once.
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

impl ProcessHandle {
    fn poll(&self) -> std::io::Result<Option<Option<i32>>> {
        // SAFETY: the handle is open for synchronize and limited query.
        match unsafe { WaitForSingleObject(self.0, 0) } {
            WAIT_TIMEOUT => Ok(None),
            WAIT_OBJECT_0 => {
                let mut code = 0;
                // SAFETY: as above; `code` outlives the call.
                unsafe { GetExitCodeProcess(self.0, &mut code) }?;
                Ok(Some(Some(code as i32)))
            }
            _ => Err(Error::last_os_error()),
        }
    }
}

/// Watch a process that is not our child.
///
/// # Errors
/// Fails when the PID cannot be opened (for instance, it already ended): its
/// exit code is then unknowable, so this must never count as success.
pub(super) fn poll_pid(pid: u32) -> std::io::Result<Poll> {
    let access = PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION;
    // SAFETY: the returned handle is owned by `ProcessHandle`.
    let process = ProcessHandle(unsafe { OpenProcess(access, false, pid) }?);
    Ok(Box::new(move || process.poll()))
}
