//! Transcribe separate microphone and call tracks with the selected Ark provider, then request notes.
//!
//! One meeting is worked on at a time, on its own thread, after the
//! recording's own processing has finished, so the next recording can start
//! at once. Every stage is written to `meeting-status.json` and announced,
//! so the viewer shows where it stands.

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::time::Duration;

use clipy_local_edition::disclosure::Recipient;
use clipy_local_edition::settings::{moment_provider, MomentProvider};
use clipy_local_meetings::assemble::{self, SpeakerTurn, TrackSegment};
use clipy_local_meetings::model::{Notes, NotesState};
use clipy_local_meetings::notes::{self, Context, Error as NotesError, Prompt};
use clipy_local_meetings::{level, sources, track};
use clipy_local_moments::ProviderConfig;
use parking_lot::Mutex;
use serde_json::Value;
use tauri::{AppHandle, Runtime};

use super::{
    read_meeting, save_meeting, write_status, FILE_LOCK,
};

/// One meeting at a time: the models use most of the CPU.
static JOB_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Job {
    /// Transcript from the tracks, then notes.
    Everything,
    /// Notes only, from the saved transcript.
    Notes,
}

const NO_MODEL: &str = "请先在设置中配置方舟语音密钥";
const NO_WRITER: &str = "会议转写已就绪。请在「模型与转写」中配置方舟文本模型后再生成纪要。";
/// Answer tokens allowed for the notes.
const NOTES_MAX_TOKENS: u32 = 4096;
/// Time allowed for one notes request: a model on this computer can take
/// minutes to read a long meeting.
const LOCAL_ATTEMPT: Duration = Duration::from_secs(10 * 60);
const HOSTED_ATTEMPT: Duration = Duration::from_secs(3 * 60);

/// Starts (or queues) work on a meeting. Returns false when that meeting is
/// already being worked on or waiting its turn.
pub(crate) fn spawn<R: Runtime>(app: AppHandle<R>, dir: PathBuf, job: Job, compact: bool) -> bool {
    if !super::mark_running(&dir) {
        return false;
    }
    let thread_dir = dir.clone();
    let result = std::thread::Builder::new()
        .name("clipy-meeting".into())
        .spawn(move || {
            let dir = thread_dir;
            {
                let _one_at_a_time = JOB_LOCK.lock();
                if let Err(message) = run(&app, &dir, job) {
                    tracing::warn!("meeting processing stopped: {message}");
                    write_status(&app, &dir, "failed", &message);
                } else if compact && read_meeting(&dir).is_some_and(|m| m.notes_state == NotesState::Ready && m.notes.is_some()) {
                    // Only the initial successful run can dispose of a meeting video.
                    if let Some(mut status) = crate::local::read_status(&dir).filter(|s| s.stage == "ready") {
                        use crate::local::storage;
                        if let Err(e) = storage::settle(&dir, storage::Mode::Light, &AtomicBool::new(false), &mut status, true) {
                            tracing::warn!("meeting storage: {e}");
                        } else {
                            use tauri::Emitter;
                            let _ = app.emit(crate::types::EVENT_LOCAL_RECORDING_PROGRESS, &status);
                        }
                    }
                }
            }
            super::mark_done(&dir);
            super::announce(&app, &dir);
        });
    if let Err(error) = result {
        tracing::warn!("meeting thread could not start: {error}");
        super::mark_done(&dir);
        return false;
    }
    true
}

fn run<R: Runtime>(app: &AppHandle<R>, dir: &Path, job: Job) -> Result<(), String> {
    if job == Job::Everything || read_meeting(dir).is_none() {
        transcript(app, dir)?;
    }
    write_status(app, dir, "writing", "正在生成会议纪要");
    notes_for(app, dir);
    write_status(app, dir, "ready", "");
    Ok(())
}

fn transcript<R: Runtime>(app: &AppHandle<R>, dir: &Path) -> Result<(), String> {
    write_status(
        app,
        dir,
        "transcribing",
        "正在转写麦克风和系统音频",
    );
    let read = |name: &str| -> Option<Vec<f32>> {
        let path = dir.join(name);
        if !path.is_file() {
            return None;
        }
        match track::read_track(&path) {
            Ok(pcm) => Some(pcm),
            Err(error) => {
                tracing::warn!(file = name, "meeting track unreadable: {error}");
                None
            }
        }
    };
    let mic_pcm = read(track::MIC_FILE);
    let call_pcm = read(track::SYSTEM_FILE).ok_or("无法读取系统音轨。")?;
    let cancel = AtomicBool::new(false);

    let mic = match &mic_pcm {
        Some(pcm) => transcribe(app, dir, pcm, &cancel)?,
        None => Vec::new(),
    };
    let call = transcribe(app, dir, &call_pcm, &cancel)?;

    // Preserve the two captured tracks without downloading a diarization model.
    let turns: Option<Vec<SpeakerTurn>> = None;
    let mic_level = mic_pcm.as_deref().map(level::envelope);
    let call_level = level::envelope(&call_pcm);
    let duration_ms = metadata_duration(dir)
        .unwrap_or(call_pcm.len() as u64 * 1000 / u64::from(track::TRACK_RATE));
    drop(call_pcm);
    drop(mic_pcm);

    let mut meeting = assemble::assemble(&assemble::Input {
        mic: &mic,
        call: &call,
        turns: turns.as_deref(),
        mic_level: mic_level.as_deref(),
        call_level: Some(&call_level),
        duration_ms,
    });
    meeting.title = crate::local::normalized_title(dir);
    meeting.app = std::fs::read(dir.join(super::CALL_FILE))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v["app"].as_str().map(str::to_string));

    let _lock = FILE_LOCK.lock();
    // A transcript made again keeps what the user did with the last one: the
    // names go to the voices that spoke at the same times, and the notes stay
    // (linked again to the new lines) until new notes replace them, so a
    // provider that is down never costs the notes and their ticks.
    if let Some(previous) = read_meeting(dir) {
        meeting.carry_names(&previous);
        if let Some(mut notes) = previous.notes {
            let parsed = notes::parse(&notes.markdown);
            notes.sources = sources::link(&parsed.lines, &meeting.utterances);
            meeting.notes = Some(notes);
            meeting.notes_state = NotesState::Ready;
        }
    }
    tracing::info!(
        lines = meeting.utterances.len(),
        voices = meeting.speakers.len(),
        echo_dropped = meeting.echo_dropped,
        voices_split = meeting.voices_split,
        "meeting transcript assembled"
    );
    save_meeting(dir, &meeting).map_err(|e| format!("The meeting could not be saved: {e}"))?;
    Ok(())
}

fn metadata_duration(dir: &Path) -> Option<u64> {
    std::fs::read(dir.join("metadata.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|m| m["duration_ms"].as_u64())
}

pub(crate) fn transcription_model_label<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    crate::local::cloud_dictation_ready(app).then(|| {
        let kind = crate::local::settings::load_settings(app).transcription.kind;
        format!("{} · 豆包语音识别 2.0", kind.provider_name().unwrap_or("方舟"))
    })
}

fn transcribe<R: Runtime>(
    app: &AppHandle<R>,
    dir: &Path,
    pcm: &[f32],
    cancel: &AtomicBool,
) -> Result<Vec<TrackSegment>, String> {
    if pcm.is_empty() {
        return Ok(Vec::new());
    }
    if cancel.load(std::sync::atomic::Ordering::Relaxed) {
        return Err("已取消转写".into());
    }
    let transcript = crate::local::transcribe_ark(
        app, Some(dir), pcm, &clipy_local_stt::CancelToken::new(),
    ).ok_or(NO_MODEL)?.map_err(|e| e.to_string())?;
    let mut segments: Vec<Value> = transcript
        .segments
        .iter()
        .filter(|s| !s.text.trim().is_empty())
        .map(|s| {
            serde_json::json!({
                "startMs": s.start_ms,
                "endMs": s.end_ms.max(s.start_ms),
                "text": s.text.trim(),
            })
        })
        .collect();
    crate::transcript_cleanup::clean_segments(
        &mut segments,
        transcript.language.as_deref(),
        |_| false,
    );
    crate::transcription_dictionary::correct_segments(dir, &mut segments, |_| false);
    Ok(segments
        .into_iter()
        .map(|s| TrackSegment {
            start_ms: s["startMs"].as_u64().unwrap_or(0),
            end_ms: s["endMs"].as_u64().unwrap_or(0),
            text: s["text"].as_str().unwrap_or("").to_string(),
        })
        .collect())
}

/// The model provider that writes the notes, with where the text goes and
/// whether it runs on this computer; or why there is none.
pub(crate) fn notes_writer<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<(ProviderConfig, Recipient, bool), String> {
    let settings = crate::local::settings::load_settings(app);
    let keys = crate::local::settings::load_keys(&settings);
    match moment_provider(&settings, &keys) {
        MomentProvider::Ready { config, recipient } => {
            let local = recipient.is_this_computer();
            Ok((config, recipient, local))
        }
        MomentProvider::RulesOnly => Err(NO_WRITER.into()),
        MomentProvider::Unusable { message } => Err(message),
    }
}

fn set_notes_state<R: Runtime>(app: &AppHandle<R>, dir: &Path, state: NotesState) {
    let _lock = FILE_LOCK.lock();
    if let Some(mut meeting) = read_meeting(dir) {
        meeting.notes_state = state;
        if let Err(error) = save_meeting(dir, &meeting) {
            tracing::warn!("meeting notes state not saved: {error}");
        }
    }
    drop(_lock);
    super::announce(app, dir);
}

fn notes_for<R: Runtime>(app: &AppHandle<R>, dir: &Path) {
    let Some(meeting) = read_meeting(dir) else {
        return;
    };
    if meeting.utterances.is_empty() {
        set_notes_state(
            app,
            dir,
            NotesState::Failed {
                message: "未识别到语音，无法生成会议纪要。"
                    .into(),
            },
        );
        return;
    }
    let (mut config, recipient, local) = match notes_writer(app) {
        Ok(writer) => writer,
        Err(message) => {
            set_notes_state(app, dir, NotesState::Failed { message });
            return;
        }
    };
    config.attempt_timeout = if local { LOCAL_ATTEMPT } else { HOSTED_ATTEMPT };
    // Recorded before anything is sent, so the AREC never understates it.
    if let Err(error) = crate::local::record_notes_recipient(dir, recipient.clone()) {
        tracing::warn!("disclosure not updated, notes not requested: {error:#}");
        set_notes_state(
            app,
            dir,
            NotesState::Failed {
                message:
                    "无法记录会议转写的接收方，已停止发送。"
                        .into(),
            },
        );
        return;
    }
    set_notes_state(app, dir, NotesState::Writing);
    let budget = if local {
        notes::LOCAL_BUDGET_CHARS
    } else {
        notes::HOSTED_BUDGET_CHARS
    };
    let ctx = Context {
        title: meeting.title.clone(),
        started: None,
        app: meeting.app.clone(),
        user_notes: None,
        vocabulary: Vec::new(),
    };
    let handle = tauri::async_runtime::handle();
    let ask = |prompt: &Prompt| {
        handle.block_on(clipy_local_moments::complete_text(
            &config,
            &prompt.system,
            &prompt.user,
            NOTES_MAX_TOKENS,
        ))
    };
    let started = std::time::Instant::now();
    let generated = notes::generate(&meeting, &ctx, budget, rand::random::<u64>(), ask);
    let written_by = format!("{} ({})", recipient.name, recipient.host);
    let state = match generated {
        Ok(generated) => {
            tracing::info!(
                requests = generated.requests,
                took_ms = started.elapsed().as_millis() as u64,
                "meeting notes written"
            );
            let _lock = FILE_LOCK.lock();
            // Re-read: a rename may have landed while the model was writing.
            let mut latest = read_meeting(dir).unwrap_or_else(|| meeting.clone());
            let parsed = notes::parse(&generated.markdown);
            let links = sources::link(&parsed.lines, &latest.utterances);
            latest.notes = Some(Notes {
                markdown: generated.markdown,
                title: generated.title,
                decisions: generated.decisions,
                action_items: generated.action_items,
                sources: links,
                written_by,
                written_at_ms: now_ms(),
            });
            // The model was given the names from before that rename.
            latest.rename_in_notes_since(&meeting);
            latest.notes_state = NotesState::Ready;
            if let Err(error) = save_meeting(dir, &latest) {
                tracing::warn!("meeting notes not saved: {error}");
            }
            drop(_lock);
            super::announce(app, dir);
            return;
        }
        Err(NotesError::Ask(error)) => {
            // `describe` and the reason never hold a key or the transcript.
            tracing::warn!(error = %error.describe(), "meeting notes request failed");
            NotesState::Failed {
                message: format!(
                    "{written_by} {}。请点击「撰写会议纪要」重试。",
                    clipy_local_edition::disclosure::failure_reason(&error)
                ),
            }
        }
        Err(NotesError::Empty) => NotesState::Failed {
            message: format!("{written_by} 未返回纪要，请重试或更换文本模型。"),
        },
        Err(NotesError::NoTranscript) => NotesState::Failed {
            message: "未识别到语音，无法生成会议纪要。".into(),
        },
    };
    set_notes_state(app, dir, state);
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Supply synthetic Mandarin speech only. This test sends audio for ASR and
/// the resulting transcript for notes to the configured Ark provider.
#[cfg(all(test, target_os = "macos"))]
#[test]
#[ignore = "requires an approved synthetic 16 kHz mono WAV and live Agent Plan access"]
fn agent_plan_meeting() -> anyhow::Result<()> {
    let dir = PathBuf::from(std::env::var("CLIPY_TEST_MEETING_OUTPUT")?);
    let speech = PathBuf::from(std::env::var("CLIPY_TEST_MEETING_WAV")?);
    std::fs::create_dir(&dir)?;
    std::fs::copy(speech, dir.join(track::SYSTEM_FILE))?;
    let mut context = tauri::test::mock_context(tauri::test::noop_assets());
    context.config_mut().identifier = "online.clipy.local".into();
    let app = tauri::test::mock_builder()
        .plugin(tauri_plugin_store::Builder::new().build())
        .build(context)?;
    run(app.handle(), &dir, Job::Everything).map_err(anyhow::Error::msg)?;
    let meeting = read_meeting(&dir).unwrap();
    assert!(!meeting.utterances.is_empty());
    assert!(matches!(meeting.notes_state, NotesState::Ready));
    assert!(!meeting.notes.unwrap().markdown.is_empty());
    let record: Value = serde_json::from_slice(&std::fs::read(dir.join("disclosure.json"))?)?;
    assert_eq!(record["audio"][0]["host"], "openspeech.bytedance.com");
    assert_eq!(record["notes"][0]["host"], "ark.cn-beijing.volces.com");
    Ok(())
}
