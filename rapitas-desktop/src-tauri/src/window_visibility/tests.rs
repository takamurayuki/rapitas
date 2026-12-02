use super::*;

fn rect(left: i32, top: i32, right: i32, bottom: i32) -> Rect {
    Rect {
        left,
        top,
        right,
        bottom,
    }
}

const TARGET: Rect = Rect {
    left: 0,
    top: 0,
    right: 100,
    bottom: 100,
};

#[test]
fn one_window_containing_the_target_covers_it() {
    assert!(is_fully_covered(TARGET, &[TARGET]));
    assert!(is_fully_covered(TARGET, &[rect(-10, -10, 200, 200)]));
}

#[test]
fn a_partly_covered_target_is_not_covered() {
    assert!(!is_fully_covered(TARGET, &[rect(0, 0, 100, 99)]));
    assert!(!is_fully_covered(TARGET, &[rect(50, 50, 200, 200)]));
}

#[test]
fn two_windows_together_can_cover_the_target() {
    let halves = [rect(0, 0, 50, 100), rect(50, 0, 100, 100)];
    assert!(is_fully_covered(TARGET, &halves));
}

#[test]
fn a_hole_in_the_middle_keeps_the_target_visible() {
    let ring = [
        rect(0, 0, 100, 40),
        rect(0, 60, 100, 100),
        rect(0, 40, 40, 60),
        rect(60, 40, 100, 60),
    ];
    assert!(!is_fully_covered(TARGET, &ring));
}

#[test]
fn windows_elsewhere_or_none_do_not_cover() {
    assert!(!is_fully_covered(TARGET, &[rect(100, 0, 300, 100)]));
    assert!(!is_fully_covered(TARGET, &[]));
}

#[test]
fn an_empty_target_counts_as_not_covered() {
    let everything = [rect(-10, -10, 200, 200)];
    assert!(!is_fully_covered(rect(0, 0, 0, 100), &everything));
    assert!(!is_fully_covered(rect(0, 50, 100, 50), &everything));
}

const PLAIN: OccluderAttrs = OccluderAttrs {
    own_process: false,
    visible: true,
    minimized: false,
    cloaked: false,
    layered: false,
    transparent: false,
    topmost: false,
    no_redirection_bitmap: false,
    has_region: false,
    frame: Some(TARGET),
};

#[test]
fn an_ordinary_window_counts_as_an_occluder() {
    assert!(counts_as_occluder(&PLAIN));
    // Either flag alone is an ordinary window; only the pair is an overlay.
    assert!(counts_as_occluder(&OccluderAttrs {
        topmost: true,
        ..PLAIN
    }));
    assert!(counts_as_occluder(&OccluderAttrs {
        no_redirection_bitmap: true,
        ..PLAIN
    }));
}

#[test]
fn windows_that_may_show_what_is_below_do_not_count() {
    let excluded = [
        OccluderAttrs {
            own_process: true,
            ..PLAIN
        },
        OccluderAttrs {
            visible: false,
            ..PLAIN
        },
        OccluderAttrs {
            minimized: true,
            ..PLAIN
        },
        OccluderAttrs {
            cloaked: true,
            ..PLAIN
        },
        OccluderAttrs {
            layered: true,
            ..PLAIN
        },
        OccluderAttrs {
            transparent: true,
            ..PLAIN
        },
        OccluderAttrs {
            topmost: true,
            no_redirection_bitmap: true,
            ..PLAIN
        },
        OccluderAttrs {
            has_region: true,
            ..PLAIN
        },
        OccluderAttrs {
            frame: None,
            ..PLAIN
        },
    ];
    for attrs in excluded {
        assert!(!counts_as_occluder(&attrs), "{attrs:?}");
    }
}

#[test]
fn hidden_is_any_of_not_visible_minimized_or_covered() {
    for (visible, minimized, covered, hidden) in [
        (true, false, false, false),
        (true, false, true, true),
        (true, true, false, true),
        (true, true, true, true),
        (false, false, false, true),
        (false, false, true, true),
        (false, true, false, true),
        (false, true, true, true),
    ] {
        assert_eq!(
            decide_hidden(visible, minimized, covered),
            hidden,
            "visible={visible} minimized={minimized} covered={covered}"
        );
    }
}

#[test]
fn without_a_work_area_the_target_is_unchanged() {
    assert_eq!(clip_to(TARGET, None), TARGET);
}

// A maximized borderless window hangs a few px outside its monitor, where no
// other window can cover it.
#[test]
fn an_overhang_is_clipped_to_the_work_area() {
    let maximized = rect(-8, -8, 1928, 1048);
    let work_area = rect(0, 0, 1920, 1040);
    let clipped = clip_to(maximized, Some(work_area));
    assert_eq!(clipped, work_area);
    assert!(!is_fully_covered(maximized, &[work_area]));
    assert!(is_fully_covered(clipped, &[work_area]));
}

#[test]
fn a_target_outside_the_work_area_clips_to_nothing() {
    let clipped = clip_to(TARGET, Some(rect(500, 500, 600, 600)));
    assert!(!is_fully_covered(
        clipped,
        &[rect(-1000, -1000, 1000, 1000)]
    ));
}

#[test]
fn only_the_first_value_and_changes_are_reported() {
    let mut last = HashMap::new();
    assert!(record_change(&mut last, "main", false));
    assert!(!record_change(&mut last, "main", false));
    assert!(record_change(&mut last, "main", true));
    assert!(!record_change(&mut last, "main", true));
    // Each window is tracked on its own.
    assert!(record_change(&mut last, "rapi-float", true));
    assert!(record_change(&mut last, "main", false));
    assert!(!record_change(&mut last, "rapi-float", true));
}

#[test]
fn a_window_never_judged_reads_as_shown() {
    let state = WindowVisibilityState::default();
    assert!(!state.payload("main").hidden);
}

#[test]
fn the_answer_is_the_last_recorded_value_of_that_window() {
    let state = WindowVisibilityState::default();
    record_change(&mut state.last.lock().unwrap(), "main", true);
    assert!(state.payload("main").hidden);
    assert!(!state.payload("rapi-float").hidden);
}

#[test]
fn the_payload_carries_label_and_hidden() {
    let payload = VisibilityPayload {
        label: "rapi-float".into(),
        hidden: true,
    };
    assert_eq!(
        serde_json::to_value(payload).unwrap(),
        serde_json::json!({ "label": "rapi-float", "hidden": true })
    );
}

// The wiring needs a running app, so it is held by the source.
#[test]
fn the_watch_is_started_registered_and_woken() {
    let setup = include_str!("../app_setup.rs");
    assert!(setup.contains("window_visibility::start(app.handle())"));
    assert!(setup.contains("window_visibility::get_window_visibility"));
    assert!(setup.contains("manage(crate::window_visibility::WindowVisibilityState::default())"));
    assert!(setup.contains("on_window_event(crate::app_window_events::handle)"));
    let events = include_str!("../app_window_events.rs");
    // Once for hiding to the tray, once for main's focus/size/position events.
    assert_eq!(
        events.matches("window_visibility::request_refresh").count(),
        2
    );
    assert!(!events.contains("app://visibility\","));
    let commands = include_str!("../window_commands.rs");
    assert!(commands.contains("window_visibility::request_refresh"));
}
