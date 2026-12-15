//! quit::tests
//!
//! Every effect is faked: no process is spawned, no port is opened and no
//! dialog is shown. `system::SystemDeps` is never constructed here.

use std::cell::RefCell;

use super::*;

/// Fake effects that log each call and can press Quit again from inside one.
struct Fake<'a> {
    gate: &'a QuitGate,
    activity: Activity,
    accept: bool,
    outcome: StopOutcome,
    reenter_in: Option<&'static str>,
    calls: RefCell<Vec<&'static str>>,
    messages: RefCell<Vec<String>>,
    records: RefCell<Vec<String>>,
    nested: RefCell<Vec<(QuitResult, Vec<&'static str>)>>,
}

impl<'a> Fake<'a> {
    fn new(gate: &'a QuitGate, activity: Activity) -> Self {
        Self {
            gate,
            activity,
            accept: true,
            outcome: StopOutcome::Succeeded,
            reenter_in: None,
            calls: RefCell::default(),
            messages: RefCell::default(),
            records: RefCell::default(),
            nested: RefCell::default(),
        }
    }

    fn call(&self, name: &'static str) {
        self.calls.borrow_mut().push(name);
        if self.reenter_in == Some(name) {
            // A separate fake without re-entry, so a broken gate cannot recurse.
            let second = Fake::new(self.gate, Activity::Busy);
            let result = handle_quit(self.gate, Mode::DevStop, &second);
            let calls = second.calls.take();
            self.nested.borrow_mut().push((result, calls));
        }
    }

    fn run(&self, mode: Mode) -> QuitResult {
        handle_quit(self.gate, mode, self)
    }

    fn calls(&self) -> Vec<&'static str> {
        self.calls.borrow().clone()
    }
}

impl QuitDeps for Fake<'_> {
    fn read_activity(&self) -> Activity {
        self.call("read_activity");
        self.activity
    }
    fn confirm(&self, message: &str) -> bool {
        self.messages.borrow_mut().push(message.to_string());
        self.call("confirm");
        self.accept
    }
    fn kill_terminals(&self) {
        self.call("kill_terminals");
    }
    fn kill_backend(&self) {
        self.call("kill_backend");
    }
    fn run_dev_stop(&self) -> StopOutcome {
        self.call("run_dev_stop");
        self.outcome.clone()
    }
    fn record(&self, message: &str) {
        self.records.borrow_mut().push(message.to_string());
        self.call("record");
    }
    fn exit(&self) {
        self.call("exit");
    }
}

#[test]
fn second_quit_is_ignored_while_reading_confirming_and_stopping() {
    for stage in ["read_activity", "confirm", "run_dev_stop"] {
        let gate = QuitGate::new();
        let mut fake = Fake::new(&gate, Activity::Busy);
        fake.reenter_in = Some(stage);

        assert_eq!(fake.run(Mode::DevStop), QuitResult::Exited, "{stage}");

        let nested = fake.nested.borrow();
        assert_eq!(*nested, [(QuitResult::AlreadyRunning, vec![])], "{stage}");
        let count = |name| fake.calls().iter().filter(|c| **c == name).count();
        assert_eq!(count("confirm"), 1, "{stage}");
        assert_eq!(count("run_dev_stop"), 1, "{stage}");
    }
}

#[test]
fn quit_is_accepted_again_after_cancel() {
    let gate = QuitGate::new();
    let mut first = Fake::new(&gate, Activity::Busy);
    first.accept = false;
    assert_eq!(first.run(Mode::DevStop), QuitResult::Cancelled);

    let second = Fake::new(&gate, Activity::Busy);
    assert_eq!(second.run(Mode::DevStop), QuitResult::Exited);
}

#[test]
fn quit_stays_closed_after_proceeding_to_exit() {
    let gate = QuitGate::new();
    assert_eq!(
        Fake::new(&gate, Activity::Idle).run(Mode::DevStop),
        QuitResult::Exited
    );

    let late = Fake::new(&gate, Activity::Idle);
    assert_eq!(late.run(Mode::DevStop), QuitResult::AlreadyRunning);
    assert!(late.calls().is_empty());
}

#[test]
fn cancel_stops_nothing_not_even_terminals() {
    for activity in [Activity::Busy, Activity::Unknown] {
        let gate = QuitGate::new();
        let mut fake = Fake::new(&gate, activity);
        fake.accept = false;

        assert_eq!(fake.run(Mode::DevStop), QuitResult::Cancelled);
        assert_eq!(fake.calls(), ["read_activity", "confirm"], "{activity:?}");
    }
}

#[test]
fn an_unread_worker_asks_as_unknown_and_cancel_stops_nothing() {
    // The exact bodies the backend answers when the worker cannot be read
    // (auto-run-activity.routes.test.ts), including with no auto-run running.
    for body in [
        r#"{"runningAutoRuns":0,"activeExecutions":null,"activeExecutionsDegraded":true}"#,
        r#"{"runningAutoRuns":null,"activeExecutions":null,"activeExecutionsDegraded":true}"#,
        r#"{"runningAutoRuns":0,"activeExecutions":0,"activeExecutionsDegraded":true}"#,
    ] {
        let activity = super::system::parse_activity(&format!("HTTP/1.1 200 OK\r\n\r\n{body}"));
        let gate = QuitGate::new();
        let mut fake = Fake::new(&gate, activity);
        fake.accept = false;

        assert_eq!(fake.run(Mode::DevStop), QuitResult::Cancelled, "{body}");
        assert_eq!(*fake.messages.borrow(), [UNKNOWN_MESSAGE], "{body}");
        assert_eq!(fake.calls(), ["read_activity", "confirm"], "{body}");
    }
}

#[test]
fn accepting_the_confirmation_stops_and_exits_with_the_matching_message() {
    for (activity, message) in [
        (Activity::Busy, BUSY_MESSAGE),
        (Activity::Unknown, UNKNOWN_MESSAGE),
    ] {
        let gate = QuitGate::new();
        let fake = Fake::new(&gate, activity);

        assert_eq!(fake.run(Mode::DevStop), QuitResult::Exited);
        assert_eq!(*fake.messages.borrow(), [message]);
        assert_eq!(
            fake.calls(),
            [
                "read_activity",
                "confirm",
                "kill_terminals",
                "run_dev_stop",
                "record",
                "exit"
            ]
        );
    }
    assert!(UNKNOWN_MESSAGE.contains("状態不明"));
}

#[test]
fn idle_dev_quit_runs_the_dev_stop_then_exits_without_asking() {
    let gate = QuitGate::new();
    let fake = Fake::new(&gate, Activity::Idle);

    assert_eq!(fake.run(Mode::DevStop), QuitResult::Exited);
    assert_eq!(
        fake.calls(),
        [
            "read_activity",
            "kill_terminals",
            "run_dev_stop",
            "record",
            "exit"
        ]
    );
}

#[test]
fn failed_or_timed_out_stop_is_recorded_before_exit() {
    for (outcome, expected) in [
        (StopOutcome::Failed("exit code 1".into()), "exit code 1"),
        (StopOutcome::TimedOut, "timed out"),
    ] {
        let gate = QuitGate::new();
        let mut fake = Fake::new(&gate, Activity::Idle);
        fake.outcome = outcome;

        assert_eq!(fake.run(Mode::DevStop), QuitResult::Exited);
        assert!(fake.calls().ends_with(&["record", "exit"]));
        assert!(fake.records.borrow()[0].contains(expected), "{expected}");
    }
}

#[test]
fn release_quit_keeps_its_order_and_never_asks_or_runs_the_dev_stop() {
    let gate = QuitGate::new();
    let fake = Fake::new(&gate, Activity::Busy);

    assert_eq!(fake.run(Mode::Release), QuitResult::Exited);
    assert_eq!(fake.calls(), ["kill_terminals", "kill_backend", "exit"]);
}

#[test]
fn only_windows_debug_builds_run_the_dev_stop() {
    assert_eq!(mode_for(true, true), Mode::Release);
    assert_eq!(mode_for(true, false), Mode::Release);
    assert_eq!(mode_for(false, true), Mode::DevStop);
    assert_eq!(mode_for(false, false), Mode::Plain);

    let gate = QuitGate::new();
    let fake = Fake::new(&gate, Activity::Busy);
    assert_eq!(fake.run(Mode::Plain), QuitResult::Exited);
    assert_eq!(fake.calls(), ["kill_terminals", "exit"]);
}
