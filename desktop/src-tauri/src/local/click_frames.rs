//! Expand only selected click evidence. Spoken cues keep their original
//! timestamp even if the matched mouse-down happened several seconds later.
use super::{event_time, sidecar_events, Moment};
use serde_json::{json, Value};

pub(super) struct Job<'a> {
    pub moment: &'a Moment,
    pub at: u64,
    pub filename: String,
    click: Option<Click>,
}

// A captured UI can still be showing its pressed state 300 ms after
// the input event. Leave time for the system to present the next state.
const BEFORE_MS: u64 = 80;
const AFTER_MS: u64 = 560;
const EDGE_MS: u64 = 40;

struct Click {
    phase: &'static str,
    start: u64,
    released: u64,
    limit: u64,
}

impl Job<'_> {
    /// Decoder tolerances are platform dependent. Only label an actual
    /// before/after when the decoded timestamp proves it.
    pub fn annotate(&self, frame: &mut Value) -> bool {
        let Some(c) = &self.click else { return true };
        let Some(ms) = frame["frameTimeMs"].as_f64() else {
            return false;
        };
        let label = match c.phase {
            "before" if ms < c.start as f64 => "点击前",
            "after" if ms > c.released as f64 && ms < c.limit as f64 => "点击后",
            _ => return false,
        };
        frame["clickPhase"] = json!(c.phase);
        frame["clickAtMs"] = json!(c.start);
        frame["momentAtMs"] = json!(self.moment.timestamp_ms);
        frame["timestampMs"] = json!(ms.round() as u64);
        frame["reason"] = json!(format!("{label} · {}", self.moment.reason));
        true
    }
}

pub(super) fn plan<'a>(
    moments: &'a [Moment],
    interactions: &Value,
    duration: u64,
    gaps: &mut Vec<String>,
) -> Vec<Job<'a>> {
    let events: Vec<_> = sidecar_events(interactions)
        .into_iter()
        .filter(|e| matches!(e["kind"].as_str(), Some("down" | "up")))
        .collect();
    let time = |e: &Value| event_time(e).unwrap().round() as u64;
    let mut jobs = Vec::new();
    for moment in moments {
        let start = moment.frame_at();
        if !matches!(moment.source.as_deref(), Some("click" | "fused")) {
            jobs.push(Job {
                moment,
                at: start,
                click: None,
                filename: format!("frames/{:012}.jpg", moment.timestamp_ms),
            });
            continue;
        }
        let index = events.partition_point(|e| time(e) < start.saturating_sub(1));
        let down = events[index..]
            .iter()
            .take_while(|e| time(e) <= start.saturating_add(1))
            .position(|e| e["kind"] == "down")
            .map(|i| index + i);
        let mut released = start;
        let mut limit = duration;
        for event in events[down.map_or(index, |i| i + 1)..].iter().copied() {
            if event["kind"] == "down" {
                limit = limit.min(time(event));
                break;
            }
            if released == start && down.is_some_and(|i| events[i]["button"] == event["button"]) {
                released = start.max(time(event));
            }
        }
        let mut add = |at, phase| {
            jobs.push(Job {
                moment,
                at,
                click: Some(Click {
                    phase,
                    start,
                    released,
                    limit,
                }),
                filename: format!("frames/{:012}-{phase}.jpg", moment.timestamp_ms),
            });
        };
        if start > 0 {
            add(start.saturating_sub(BEFORE_MS), "before");
        } else {
            gaps.push("0 ms 位于录制起点，没有点击前画面。".into());
        }
        // Leave a frame of margin at the next click or the end of the movie.
        let after = released
            .saturating_add(AFTER_MS)
            .min(limit.saturating_sub(EDGE_MS));
        if after > released {
            add(after, "after");
        } else {
            gaps.push(format!("{start} ms 点击后到下次操作或录制结束间隔过短。"));
        }
        if start == 0 && after <= released {
            jobs.push(Job {
                moment,
                at: start,
                click: None,
                filename: format!("frames/{:012}.jpg", moment.timestamp_ms),
            });
        }
    }
    jobs.sort_by_key(|job| job.at);
    jobs
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paired_click_frames_follow_release_and_actual_time() {
        let moments = [
            Moment {
                source: Some("fused".into()),
                timestamp_ms: 340,
                frame_at_ms: Some(1000),
                ..Default::default()
            },
            Moment {
                timestamp_ms: 2000,
                source: Some("hover".into()),
                ..Default::default()
            },
        ];
        let events = json!({"events":[{"kind":"down","button":1,"time_ms":1000.2},
            {"kind":"up","button":1,"time_ms":1200.3},{"kind":"down","time_ms":1440}]});
        let mut gaps = vec![];
        let jobs = plan(&moments, &events, 3000, &mut gaps);
        assert!(gaps.is_empty());
        assert_eq!(
            jobs.iter().map(|j| j.at).collect::<Vec<_>>(),
            [920, 1400, 2000]
        );
        assert!(!jobs[0].annotate(&mut json!({"frameTimeMs":1000})));
        assert!(!jobs[1].annotate(&mut json!({"frameTimeMs":1199})));
        assert!(!jobs[1].annotate(&mut json!({"frameTimeMs":1440})));
        let mut frame = json!({"frameTimeMs":1399.6});
        assert!(jobs[1].annotate(&mut frame));
        assert_eq!(frame["clickAtMs"], 1000);
        assert_eq!(frame["momentAtMs"], 340);
        assert_eq!(frame["clickPhase"], "after");
    }

    #[test]
    fn slow_ui_change_is_captured_after_button_release() {
        let moments = [Moment {
            source: Some("click".into()),
            timestamp_ms: 125226,
            ..Default::default()
        }];
        let events = json!({"events":[{"kind":"down","button":1,"time_ms":125225.699},
            {"kind":"up","button":1,"time_ms":125226.235}]});
        let jobs = plan(&moments, &events, 127106, &mut vec![]);
        assert_eq!(jobs[0].at, 125146);
        assert!(jobs[1].at >= 125561 + 40);
        assert_eq!(jobs[1].at, 125786);
    }

    #[test]
    fn paired_click_frames_respect_boundaries() {
        let moments = [0, 980].map(|t| Moment {
            source: Some("click".into()),
            timestamp_ms: t,
            ..Default::default()
        });
        let mut gaps = Vec::new();
        let jobs = plan(&moments, &Value::Null, 1000, &mut gaps);
        assert_eq!(jobs.len(), 2);
        assert_eq!(gaps.len(), 2);
        assert_eq!((jobs[0].at, jobs[1].at), (560, 900));
    }
}
