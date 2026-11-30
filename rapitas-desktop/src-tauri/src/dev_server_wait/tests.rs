use super::*;
use std::net::TcpListener;

/// `devUrl` exactly as the shipped Tauri config declares it.
///
/// Read from the file rather than restated, because a copy here would
/// drift with the thing it is supposed to pin.
fn configured_dev_url() -> String {
    let conf: serde_json::Value = serde_json::from_str(include_str!("../../tauri.conf.json"))
        .expect("tauri.conf.json parses");
    conf["build"]["devUrl"]
        .as_str()
        .expect("build.devUrl is a string")
        .to_string()
}

#[test]
fn navigates_to_exactly_the_configured_dev_url() {
    // Not merely to the same server. Tauri classifies a webview whose URL
    // is not the configured one as `Remote`, and the `default` capability
    // grants its permissions to local URLs only, so re-navigating the dev
    // server under its other name kills every IPC call in the window
    // ("event.listen not allowed on window \"main\"") with no way back
    // but a restart.
    assert_eq!(DEV_SERVER_URL, configured_dev_url());
}

#[test]
fn probes_the_host_and_port_it_navigates_to() {
    let url = configured_dev_url();
    let origin = url.strip_prefix("http://").expect("devUrl is http in dev");
    assert_eq!(DEV_SERVER_ADDR, origin.trim_end_matches('/'));
}

#[test]
fn reports_a_bound_port_as_listening() {
    // Port 0 lets the OS pick a free one, so the test cannot collide with
    // a real dev server on 3000.
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let addr = listener.local_addr().expect("addr");
    assert!(is_listening(addr, Duration::from_millis(500)));
}

#[test]
fn reports_a_closed_port_as_not_listening() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let addr = listener.local_addr().expect("addr");
    drop(listener);
    assert!(!is_listening(addr, Duration::from_millis(500)));
}

/// Feed a sequence of probe results and collect the reload decisions.
fn run(initially_listening: bool, probes: &[bool]) -> Vec<bool> {
    let mut watch = DevServerWatch::new(initially_listening);
    probes.iter().map(|p| watch.observe(*p)).collect()
}

#[test]
fn never_reloads_a_window_that_is_working() {
    // The original rule, kept: a window that loaded fine must not be
    // reloaded out from under the user.
    assert_eq!(run(true, &[true; 10]), vec![false; 10]);
}

#[test]
fn reloads_once_when_a_cold_start_finally_comes_up() {
    // The case this module was written for: the window navigated before
    // Next.js existed and is sitting on Chromium's error page.
    assert_eq!(
        run(false, &[false, false, true, true, true]),
        vec![false, false, true, false, false]
    );
}

// The reported defect (2026-10-19): dev.js recycled the frontend under a
// live window after a pull moved HEAD, and nothing brought the window
// back. It had sat on a loading state for ~40 minutes.
#[test]
fn reloads_when_the_frontend_is_recycled_under_a_live_window() {
    let down = [false; DOWN_PROBES_TO_CONFIRM as usize];
    let mut probes = vec![true, true];
    probes.extend_from_slice(&down);
    probes.push(true);
    let decisions = run(true, &probes);
    assert_eq!(decisions.last(), Some(&true), "{decisions:?}");
    assert_eq!(
        decisions[..decisions.len() - 1]
            .iter()
            .filter(|d| **d)
            .count(),
        0
    );
}

#[test]
fn survives_a_second_recycle() {
    let mut probes: Vec<bool> = Vec::new();
    for _ in 0..2 {
        probes.extend(std::iter::repeat_n(false, DOWN_PROBES_TO_CONFIRM as usize));
        probes.push(true);
        probes.push(true);
    }
    assert_eq!(run(true, &probes).iter().filter(|d| **d).count(), 2);
}

// A single refused connect under load is not the server going away, and
// acting on one would reload a perfectly good window.
#[test]
fn ignores_probe_flicker_below_the_confirmation_threshold() {
    let mut probes = vec![true];
    probes.extend(std::iter::repeat_n(
        false,
        DOWN_PROBES_TO_CONFIRM as usize - 1,
    ));
    probes.push(true);
    assert_eq!(run(true, &probes), vec![false; probes.len()]);
}

#[test]
fn needs_more_than_one_probe_to_call_it_down() {
    const { assert!(DOWN_PROBES_TO_CONFIRM > 1) };
}

#[test]
fn the_configured_address_parses() {
    // A typo here would silently disable the whole retry.
    assert!(DEV_SERVER_ADDR.parse::<SocketAddr>().is_ok());
}

const FAST: Duration = Duration::from_millis(500);
const SLOW: Duration = Duration::from_secs(5);

#[test]
fn a_server_not_yet_up_is_probed_fast() {
    assert_eq!(DevServerWatch::new(false).next_interval(), FAST);
}

#[test]
fn a_confirmed_server_is_probed_every_five_seconds() {
    let mut watch = DevServerWatch::new(true);
    assert_eq!(watch.next_interval(), SLOW);
    watch.observe(true);
    assert_eq!(watch.next_interval(), SLOW);
}

#[test]
fn one_miss_returns_to_fast_probing_until_the_server_answers() {
    let mut watch = DevServerWatch::new(true);
    for _ in 0..=DOWN_PROBES_TO_CONFIRM {
        watch.observe(false);
        assert_eq!(watch.next_interval(), FAST);
    }
    assert!(watch.observe(true), "the recovery still reloads");
    assert_eq!(watch.next_interval(), SLOW);
}

#[test]
fn a_flicker_goes_back_to_slow_probing() {
    let mut watch = DevServerWatch::new(true);
    watch.observe(false);
    assert!(!watch.observe(true));
    assert_eq!(watch.next_interval(), SLOW);
}

#[test]
fn the_watch_loop_sleeps_by_state() {
    let source = include_str!("../dev_server_wait.rs");
    assert!(source.contains("std::thread::sleep(watch.next_interval());"));
}
