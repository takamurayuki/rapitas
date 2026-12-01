use super::*;

const AVATAR: HitRect = HitRect {
    x: 100.0,
    y: 200.0,
    width: 68.0,
    height: 68.0,
};

#[test]
fn a_point_on_her_hits() {
    assert!(hits(&[AVATAR], 100.0, 200.0));
    assert!(hits(&[AVATAR], 167.9, 267.9));
}

#[test]
fn a_point_beside_her_passes_through() {
    assert!(!hits(&[AVATAR], 99.9, 230.0));
    assert!(!hits(&[AVATAR], 168.0, 230.0));
    assert!(!hits(&[AVATAR], 130.0, 268.0));
}

#[test]
fn nothing_reported_means_everything_passes_through() {
    assert!(!hits(&[], 0.0, 0.0));
}

#[test]
fn any_of_several_rectangles_hits() {
    let panel = HitRect {
        x: 0.0,
        y: 0.0,
        width: 448.0,
        height: 600.0,
    };
    assert!(hits(&[AVATAR, panel], 10.0, 10.0));
}

#[test]
fn a_hidden_window_is_not_polled_every_30_ms() {
    assert!(poll_interval(false) >= Duration::from_millis(500));
}

#[test]
fn a_shown_window_keeps_the_hit_test_rate() {
    assert_eq!(poll_interval(true), Duration::from_millis(30));
}

// The thread needs a running app, so that it uses the interval above is held
// by its source.
#[test]
fn the_poller_sleeps_by_visibility() {
    let source = include_str!("../rapi_float.rs");
    assert!(source.contains("std::thread::sleep(poll_interval(shown));"));
    assert!(!source.contains("sleep(HIT_POLL)"));
}
