//! The local edition selects moments with rules and the selected Ark provider.
//!
//! Every request that leaves the computer is recorded in the recording's
//! `disclosure.json` *before* it is sent, and the AREC's evidence boundary is
//! written from that record (`clipy_local_edition::disclosure`).

use std::path::Path;

use anyhow::{Context, Result};
use clipy_local_edition::disclosure::{self, failure_reason, Disclosure, SpokenOutcome};
use clipy_local_edition::moments::{plan_rules, plan_with_provider, PlannerError};
use clipy_local_edition::settings::MomentProvider;
use clipy_local_edition::sidecar;
use serde_json::Value;
use tauri::{AppHandle, Runtime};

use super::{status, validate_moments, Moment, Transcript, DEVICE};

/// This recording's record of what left the computer.
pub(super) fn read_disclosure(dir: &Path) -> Disclosure {
    Disclosure::from_bytes(std::fs::read(dir.join(disclosure::FILE)).ok().as_deref())
}

/// Change the record and write it to disk (atomically) before returning.
/// When the AREC's data statement changes, the AREC already on disk is
/// rewritten too, also before returning: callers record a request here before
/// sending it, so an agent reading `recording.arec` mid-request (or after the
/// app was killed during one) never sees less than what was sent.
pub(super) fn update_disclosure(dir: &Path, change: impl FnOnce(&mut Disclosure)) -> Result<()> {
    let mut record = read_disclosure(dir);
    let before = record.evidence_boundary(DEVICE);
    change(&mut record);
    let after = record.evidence_boundary(DEVICE);
    let temp = dir.join(format!("{}.tmp", disclosure::FILE));
    std::fs::write(&temp, record.to_bytes()).context("save disclosure.json")?;
    std::fs::rename(&temp, dir.join(disclosure::FILE)).context("save disclosure.json")?;
    if before != after {
        refresh_arec_boundary(dir, &before, &after)?;
    }
    Ok(())
}

/// Rewrites the data statement in the AREC on disk, atomically. No AREC yet
/// means the next write uses the new record anyway. An AREC without the
/// expected statement is an error, so the caller does not send.
fn refresh_arec_boundary(dir: &Path, before: &str, after: &str) -> Result<()> {
    let path = dir.join("recording.arec");
    let doc = match std::fs::read_to_string(&path) {
        Ok(doc) => doc,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error).context("read recording.arec"),
    };
    let Some(updated) = disclosure::refresh_boundary(&doc, before, after) else {
        anyhow::bail!(
            "recording.arec does not carry the expected data statement, so nothing was sent"
        );
    };
    let temp = dir.join("recording.arec.tmp");
    std::fs::write(&temp, updated).context("update recording.arec")?;
    std::fs::rename(&temp, &path).context("update recording.arec")?;
    Ok(())
}

/// Rules always; the model provider's spoken cues when one is set and
/// answers. A provider that fails costs its spoken cues, not the take: the
/// rules answer and the AREC says why spoken references are missing.
pub(super) async fn moments<R: Runtime>(
    app: &AppHandle<R>,
    dir: &Path,
    transcript: &Transcript,
    interactions: &Value,
    duration: u64,
    provider: &super::TakeProvider,
) -> Result<Vec<Moment>> {
    if duration == 0 {
        return Ok(Vec::new());
    }
    let rules = || {
        plan_rules(&sidecar::rules_input(
            &transcript.segments,
            interactions,
            duration,
        ))
    };
    let (plan, outcome) = match clipy_local_edition::settings::moment_provider(&provider.settings, &provider.keys) {
        _ if transcript.segments.is_empty() => (rules(), SpokenOutcome::NoTranscript),
        MomentProvider::RulesOnly => (rules(), SpokenOutcome::NotConfigured),
        MomentProvider::Unusable { message } => {
            tracing::warn!("model provider settings unusable; moments from the rules only");
            (rules(), SpokenOutcome::Unusable { message })
        }
        MomentProvider::Ready { config, recipient } => {
            let input = sidecar::provider_input(&transcript.segments, interactions, duration);
            match input.validate() {
                Err(error) => {
                    tracing::warn!("recording is outside the planner's limits; rules only");
                    let reason = failure_reason(&PlannerError::from(error));
                    (rules(), SpokenOutcome::Failed { recipient, reason })
                }
                Ok(()) => {
                    // Recorded before the request, so the AREC never
                    // understates what was sent, even if it then fails.
                    update_disclosure(dir, |d| d.add_text(recipient.clone()))?;
                    status(
                        app,
                        dir,
                        "selecting",
                        &format!(
                            "正在使用 {}（{}）选择关键画面",
                            recipient.name, recipient.host
                        ),
                    )?;
                    match plan_with_provider(&input, &config).await {
                        Ok(plan) => (plan, SpokenOutcome::Answered { recipient }),
                        Err(error) => {
                            // `describe` is safe to log: no key, transcript or body.
                            tracing::warn!(
                                error = %error.describe(),
                                "model provider gave no spoken moments; using the rules"
                            );
                            let reason = failure_reason(&error);
                            (rules(), SpokenOutcome::Failed { recipient, reason })
                        }
                    }
                }
            }
        }
    };
    update_disclosure(dir, |d| d.spoken = Some(outcome))?;
    validate_moments(&sidecar::plan_json(&plan), duration)
}
