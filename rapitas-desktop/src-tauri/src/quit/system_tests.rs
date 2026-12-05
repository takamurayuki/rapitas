//! quit::system_tests
//!
//! The pieces around the effects: parsing the activity answer, building the
//! stop command, waiting for it and logging. Nothing is spawned or connected.

use std::cell::Cell;
use std::path::Path;
use std::time::Duration;

use super::system::{activity_from, append_log, parse_activity, stop_command};
use super::*;

fn response(status: &str, body: &str) -> String {
    format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\n\r\n{body}")
}

fn activity_body(runs: &str, active: &str, degraded: &str) -> String {
    format!(
        r#"{{"runningAutoRuns":{runs},"activeExecutions":{active},"activeExecutionsDegraded":{degraded}}}"#
    )
}

#[test]
fn activity_is_idle_or_busy_only_when_every_field_was_read() {
    let parse =
        |runs, active| parse_activity(&response("200 OK", &activity_body(runs, active, "false")));
    assert_eq!(parse("0", "0"), Activity::Idle);
    assert_eq!(parse("1", "0"), Activity::Busy);
    assert_eq!(parse("0", "1"), Activity::Busy);
}

#[test]
fn anything_partial_or_broken_is_unknown() {
    let ok = activity_body("0", "0", "false");
    let cases = [
        response("200 OK", &activity_body("null", "1", "false")),
        response("200 OK", &activity_body("1", "null", "true")),
        response("200 OK", &activity_body("1", "1", "true")),
        response("200 OK", &activity_body("0", "0", "null")),
        response("200 OK", &activity_body("-1", "0", "false")),
        response("200 OK", r#"{"runningAutoRuns":0,"activeExecutions":0}"#),
        response(
            "200 OK",
            r#"{"activeExecutions":0,"activeExecutionsDegraded":false}"#,
        ),
        response("200 OK", "not json"),
        response("200 OK", ""),
        response("401 Unauthorized", &ok),
        response("404 Not Found", &ok),
        "HTTP/1.1 200 OK\r\n".to_string(),
        String::new(),
    ];
    for case in cases {
        assert_eq!(parse_activity(&case), Activity::Unknown, "{case:?}");
    }
}

#[test]
fn a_failed_activity_read_is_unknown_and_recorded() {
    let mut notes = Vec::new();
    let refused = Err(std::io::Error::other("connection refused"));

    let activity = activity_from(refused, |note| notes.push(note.to_string()));

    assert_eq!(activity, Activity::Unknown);
    assert!(notes.len() == 1 && notes[0].contains("connection refused"));
}

#[test]
fn stop_command_is_the_existing_dev_js_stop() {
    // Built and inspected only — never spawned.
    let command = stop_command(Path::new("repo/rapitas-desktop/src-tauri"));
    let desktop = Path::new("repo/rapitas-desktop");

    assert_eq!(command.get_program(), "node");
    let args: Vec<_> = command.get_args().collect();
    assert_eq!(
        args,
        [
            desktop.join("scripts").join("dev.js").as_os_str(),
            "--stop".as_ref()
        ]
    );
    assert_eq!(command.get_current_dir(), Some(desktop));
}

/// Drive `wait_for_exit` on a fake clock that only sleeping advances.
fn wait(mut poll: impl FnMut(Duration) -> std::io::Result<Option<Option<i32>>>) -> StopOutcome {
    let now = Cell::new(Duration::ZERO);
    wait_for_exit(
        || poll(now.get()),
        || now.get(),
        |step| now.set(now.get() + step),
        STOP_TIMEOUT,
    )
}

#[test]
fn waiting_separates_success_failure_and_timeout() {
    assert_eq!(wait(|_| Ok(Some(Some(0)))), StopOutcome::Succeeded);
    assert!(matches!(
        wait(|_| Ok(Some(Some(1)))),
        StopOutcome::Failed(_)
    ));
    assert!(matches!(wait(|_| Ok(Some(None))), StopOutcome::Failed(_)));
    assert!(matches!(
        wait(|_| Err(std::io::Error::other("gone"))),
        StopOutcome::Failed(_)
    ));
    assert_eq!(wait(|_| Ok(None)), StopOutcome::TimedOut);
}

#[test]
fn waiting_gives_up_exactly_at_the_limit_which_outlasts_the_stop_budget() {
    let last = Cell::new(Duration::ZERO);
    let outcome = wait(|now| {
        last.set(now);
        Ok(None)
    });
    assert_eq!(outcome, StopOutcome::TimedOut);
    assert_eq!(last.get(), STOP_TIMEOUT);
    // dev-stop.cjs gives itself 30 s (STOP_KILL_BUDGET_MS).
    assert!(STOP_TIMEOUT > Duration::from_secs(30));
}

#[test]
fn log_lines_are_appended_and_the_directory_is_created() {
    let root = std::env::temp_dir().join(format!("rapitas-quit-log-{}", std::process::id()));
    let file = root.join("logs").join("quit.log");

    append_log(&file, "first").unwrap();
    append_log(&file, "second").unwrap();
    let text = std::fs::read_to_string(&file).unwrap();
    std::fs::remove_dir_all(&root).unwrap();

    let lines: Vec<_> = text.lines().collect();
    assert_eq!(lines.len(), 2);
    assert!(lines[0].ends_with("first") && lines[1].ends_with("second"));
}
