//! quit::wmi_tests
//!
//! The launch route for `dev.js --stop` when job breakaway is refused. Only the
//! `#[ignore]`d probes go through WMI, and only with harmless targets.

use std::ffi::{OsStr, OsString};
use std::io::Error;
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{CloseHandle, BOOL, HANDLE};
use windows::Win32::System::JobObjects::IsProcessInJob;
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
};

use super::system::{launch_stop, CREATE_BREAKAWAY_FROM_JOB};
use super::wmi::{
    create_via_wmi, find_node, parse_wmi_result, poll_pid, wmi_command_line, wmi_launcher,
};
use super::{wait_for_exit, StopOutcome};

/// Run `launch_stop` with fakes: (result, flags of each direct try, WMI calls, notes).
fn launch(direct: Option<i32>, wmi_ok: bool) -> (Option<&'static str>, Vec<u32>, usize, usize) {
    let mut flags = Vec::new();
    let (mut wmi_calls, mut notes) = (0, 0);
    let result = launch_stop(
        |f| {
            flags.push(f);
            direct.map_or(Ok("direct"), |code| Err(Error::from_raw_os_error(code)))
        },
        || {
            wmi_calls += 1;
            wmi_ok
                .then_some("wmi")
                .ok_or_else(|| Error::other("refused"))
        },
        |_| notes += 1,
    );
    (result.ok(), flags, wmi_calls, notes)
}

#[test]
fn a_direct_start_never_touches_wmi() {
    let (result, flags, wmi, _) = launch(None, true);
    assert_eq!((result, flags.len(), wmi), (Some("direct"), 1, 0));
    assert_ne!(flags[0] & CREATE_BREAKAWAY_FROM_JOB, 0);
}

#[test]
fn refused_breakaway_goes_to_wmi_and_never_starts_inside_the_job() {
    let (result, flags, wmi, notes) = launch(Some(5), true);
    assert_eq!((result, flags.len(), wmi, notes), (Some("wmi"), 1, 1, 1));

    let (result, flags, wmi, _) = launch(Some(5), false);
    assert_eq!((result, flags.len(), wmi), (None, 1, 1));
}

#[test]
fn any_other_direct_failure_is_returned_without_wmi() {
    let (result, flags, wmi, _) = launch(Some(2), true);
    assert_eq!((result, flags.len(), wmi), (None, 1, 0));
}

#[test]
fn the_wmi_command_line_quotes_the_absolute_node_and_dev_js() {
    let desktop = Path::new(r"C:\a b\rapitas-desktop");
    let line = wmi_command_line(Path::new(r"C:\Program Files\nodejs\node.exe"), desktop);
    assert_eq!(
        line,
        r#""C:\Program Files\nodejs\node.exe" "C:\a b\rapitas-desktop\scripts\dev.js" --stop"#
    );
}

#[test]
fn the_wmi_launcher_passes_values_by_environment_not_script_text() {
    let command = wmi_launcher("\"node\" \"x'; y\" --stop", Path::new(r"C:\o'clock"));
    assert_eq!(command.get_program(), "powershell.exe");
    let args: Vec<_> = command.get_args().map(|a| a.to_string_lossy()).collect();
    assert_eq!(args[..3], ["-NoProfile", "-NonInteractive", "-Command"]);
    assert!(args[3].contains("Win32_Process") && args[3].contains("ShowWindow"));
    assert!(!args[3].contains("o'clock") && !args[3].contains("--stop"));
    let env: Vec<_> = command.get_envs().filter_map(|(_, v)| v).collect();
    assert!(env.contains(&OsStr::new("\"node\" \"x'; y\" --stop")));
    assert!(env.contains(&OsStr::new(r"C:\o'clock")));
}

#[test]
fn only_return_value_zero_with_a_real_pid_counts_as_started() {
    assert_eq!(parse_wmi_result("0 1\r\n"), Some(1));
    assert_eq!(parse_wmi_result("0 4294967295"), Some(u32::MAX));
    for bad in [
        "",
        "0",
        "0 0",
        "2 1234",
        "0 -1",
        "0 abc",
        "00 12",
        "0 12 x",
        "noise\r\n0 12",
    ] {
        assert_eq!(parse_wmi_result(bad), None, "{bad:?}");
    }
}

#[test]
fn node_is_the_first_absolute_path_entry_that_has_it() {
    let path: OsString = r"relative;C:\none;C:\first;C:\second".into();
    let has_node = |file: &Path| !file.starts_with(r"C:\none");

    let found = find_node(&path, has_node);

    assert_eq!(found.as_deref(), Some(Path::new(r"C:\first\node.exe")));
    assert_eq!(find_node(&path, |_| false), None);
    assert_eq!(find_node(OsStr::new(""), |_| true), None);
}

fn wait(pid: u32) -> StopOutcome {
    let started = Instant::now();
    wait_for_exit(
        poll_pid(pid).expect("open by pid"),
        || started.elapsed(),
        std::thread::sleep,
        Duration::from_secs(60),
    )
}

#[test]
fn waiting_by_pid_reads_the_exit_code_and_an_unopenable_pid_is_an_error() {
    let mut ok = Command::new("cmd").args(["/c", "exit 0"]).spawn().unwrap();
    let mut bad = Command::new("cmd").args(["/c", "exit 3"]).spawn().unwrap();

    // The `Child` handles keep both PIDs valid until the waits below.
    assert_eq!(wait(ok.id()), StopOutcome::Succeeded);
    assert_eq!(wait(bad.id()), StopOutcome::Failed("exit code 3".into()));
    assert!(poll_pid(0).is_err());

    let _ = (ok.wait(), bad.wait());
}

fn in_any_job(process: HANDLE) -> bool {
    let mut result = BOOL::default();
    // SAFETY: `process` is an open handle; a null job asks about any job.
    unsafe { IsProcessInJob(process, HANDLE::default(), &mut result) }.expect("IsProcessInJob");
    result.as_bool()
}

/// Measures the premise of the WMI route. Run by hand with `--ignored`; the
/// target is a harmless PowerShell that ends by itself after ten seconds.
#[test]
#[ignore = "starts a real process through WMI"]
fn wmi_probe() {
    // SAFETY: the current-process pseudo handle needs no closing.
    let own_in_job = in_any_job(unsafe { GetCurrentProcess() });
    assert!(
        own_in_job,
        "run under cargo, so that there is a job to leave"
    );

    let dir = std::env::temp_dir().join(format!("rapitas-wmi-probe-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let report = dir.join("report.txt");
    let target = format!(
        "powershell.exe -NoProfile -NonInteractive -Command \"$p = (Get-CimInstance Win32_Process \
         -Filter ('ProcessId=' + $PID)).ParentProcessId; Set-Content -LiteralPath '{}' \
         -Value @($PID, $p, (Get-Location).Path); Start-Sleep -Seconds 10; exit 7\"",
        report.display()
    );

    let pid = create_via_wmi(&target, &dir).expect("WMI create");
    // SAFETY: the handle is closed right after the one query.
    let target_in_job = unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).unwrap();
        let result = in_any_job(process);
        let _ = CloseHandle(process);
        result
    };
    let outcome = wait(pid);

    let text = std::fs::read_to_string(&report).expect("the target wrote its report");
    std::fs::remove_dir_all(&dir).unwrap();
    let lines: Vec<_> = text.lines().collect();
    println!(
        "test pid={} in_job={own_in_job}; wmi pid={pid} in_job={target_in_job} \
         outcome={outcome:?} report={lines:?} cwd_wanted={}",
        std::process::id(),
        dir.display()
    );
    assert!(!target_in_job, "the WMI process is still inside a job");
    assert_eq!(lines[0].parse::<u32>().unwrap(), pid);
    assert_ne!(lines[1].parse::<u32>().unwrap(), std::process::id());
    assert!(lines[2].eq_ignore_ascii_case(&dir.display().to_string()));
    assert_eq!(outcome, StopOutcome::Failed("exit code 7".into()));
}

/// The production command line through WMI with the real `node`, against a
/// stand-in `dev.js` in a temp directory — never the repository's.
#[test]
#[ignore = "starts a real process through WMI"]
fn wmi_node_probe() {
    let name = format!("rapitas wmi node {}", std::process::id());
    let desktop = std::env::temp_dir().join(name);
    std::fs::create_dir_all(desktop.join("scripts")).unwrap();
    std::fs::write(
        desktop.join("scripts").join("dev.js"),
        "setTimeout(() => process.exit(process.argv[2] === '--stop' ? 7 : 1), 3000);",
    )
    .unwrap();
    let path = std::env::var_os("PATH").unwrap_or_default();
    let node = find_node(&path, |file| file.is_file()).expect("node on PATH");

    let pid = create_via_wmi(&wmi_command_line(&node, &desktop), &desktop).expect("WMI create");
    let outcome = wait(pid);

    std::fs::remove_dir_all(&desktop).unwrap();
    println!("node={} pid={pid} outcome={outcome:?}", node.display());
    assert_eq!(outcome, StopOutcome::Failed("exit code 7".into()));
}
