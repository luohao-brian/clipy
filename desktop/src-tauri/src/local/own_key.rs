//! Ark speech transcription during capture and on explicit retry. The WebView cannot supply
//! a URL, model backend, credential, or fallback at recording time.
use clipy_local_edition::disclosure::Recipient;
use clipy_local_edition::settings::{transcription_plan, TranscriptionKind, TranscriptionPlan};
use clipy_local_stt::providers::agent_plan;
use tauri::{AppHandle, Runtime};

pub(crate) fn chosen<R: Runtime>(
    app: &AppHandle<R>,
) -> Option<(agent_plan::Backend, String, Recipient)> {
    selected(&super::TakeProvider::load(app))
}

fn selected(provider: &super::TakeProvider) -> Option<(agent_plan::Backend, String, Recipient)> {
    let TranscriptionPlan::Provider { kind, recipient } = transcription_plan(&provider.settings)
    else {
        return None;
    };
    let backend = match kind {
        TranscriptionKind::AgentPlan => agent_plan::Backend::AgentPlan,
        TranscriptionKind::ArkApi => agent_plan::Backend::ArkApi,
        _ => return None,
    };
    let key = provider.keys.transcription_key(kind)?.to_owned();
    Some((backend, key, recipient))
}

pub(crate) fn transcribe<R: Runtime>(
    app: &AppHandle<R>,
    dir: &std::path::Path,
    cancel: &std::sync::atomic::AtomicBool,
    video: &std::path::Path,
    transcript: &mut super::Transcript,
    transcript_path: &std::path::Path,
    provider: &super::TakeProvider,
    live: Option<agent_plan::live::Input>,
    handle: &tauri::async_runtime::RuntimeHandle,
) -> anyhow::Result<()> {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;

    use anyhow::bail;
    use clipy_local_edition::transcript as gaps;
    use clipy_local_stt::{CancelToken, SttError};

    use super::{media, status, write_json, DEVICE};

    let cancelled = || format!("Local processing cancelled. Saved files remain on this {DEVICE}.");
    let authorize = || {
        let (backend, key, recipient) = selected(provider)
            .ok_or_else(|| SttError::Engine("请先配置当前服务的语音密钥".into()))?;
        super::record_own_key_recipient(dir, &recipient)
            .map_err(|_| SttError::Engine("无法保存数据发送记录".into()))?;
        Ok((backend, key))
    };
    let streamed = live.map(|input| {
        let draft = dir.join("transcript.live.json");
        let mut first = true;
        let result = handle.block_on(input.recognize(cancel, authorize, |text| {
            if first {
                first = false;
                tracing::info!("received first interim ASR result");
                let _ = status(app, dir, "transcribing", "录制中 · 实时转写");
            }
            // A provisional result must not pass as a completed transcript on crash or retry.
            let _ = write_json(&draft, &serde_json::json!({"partial": true, "text": text}));
        }));
        let _ = std::fs::remove_file(draft);
        result
    });
    // Even a failed connection must leave the encoder free to finish the movie.
    // Do not replay the take automatically. A retry reads the sealed file.
    while !dir.join("metadata.json").exists() {
        if cancel.load(Ordering::SeqCst) {
            bail!(cancelled());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let duration_ms = std::fs::read(dir.join("metadata.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .and_then(|metadata| metadata["duration_ms"].as_u64())
        .unwrap_or(0);
    // A retry after a finished transcript keeps it, unless it ended on a
    // setting the user has had the chance to fix.
    if duration_ms > 0
        && transcript.through_ms >= duration_ms
        && !gaps::needs_retry(&transcript.gaps)
    {
        return Ok(());
    }
    // Pieces are not resumable: start over.
    *transcript = super::Transcript::default();
    let finish = |transcript: &mut super::Transcript, gap: &str, through_ms: u64| {
        transcript.gaps.push(gap.to_string());
        transcript.through_ms = through_ms;
        write_json(transcript_path, transcript)
    };
    if cancel.load(Ordering::SeqCst) {
        bail!(cancelled());
    }
    let (result, through_ms) = if let Some(streamed) = streamed {
        match streamed {
            Ok(None) => return finish(transcript, gaps::NO_SPEECH_GAP, duration_ms),
            Ok(Some(result)) => (Ok(result), duration_ms),
            Err(error) => (Err(error), duration_ms),
        }
    } else {
        status(app, dir, "transcribing", "正在读取音轨")?;
        let Some(pcm) = media::extract_pcm(video, &dir.join("cancelled"))? else {
            return finish(transcript, gaps::NO_AUDIO_GAP, duration_ms);
        };
        if cancel.load(Ordering::SeqCst) {
            bail!(cancelled());
        }
        let pcm_ms = pcm.len() as u64 * 1000 / u64::from(media::AUDIO_SAMPLE_RATE);
        let through = if duration_ms > 0 { duration_ms } else { pcm_ms };
        if agent_plan::is_silent(&pcm) {
            return finish(transcript, gaps::NO_SPEECH_GAP, through);
        }
        let (backend, key) = authorize()?;
        status(app, dir, "transcribing", "正在转写")?;
        let token = CancelToken::new();
        let finished = AtomicBool::new(false);
        let result = std::thread::scope(|scope| {
            scope.spawn(|| {
                while !finished.load(Ordering::SeqCst) {
                    if cancel.load(Ordering::SeqCst) {
                        token.cancel();
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
            });
            let result = agent_plan::transcribe_detailed(backend, &pcm, &key, &token);
            finished.store(true, Ordering::SeqCst);
            result
        });
        (result, through)
    };

    match result {
        Ok(recognition) => {
            write_json(&dir.join("speech-words.json"), &recognition.words)?;
            let result = recognition.transcript;
            transcript.segments = gaps::segment_values(
                result
                    .segments
                    .into_iter()
                    .map(|s| (s.start_ms, s.end_ms, s.text)),
                through_ms,
            );
            transcript.gaps.extend(
                result
                    .gaps
                    .iter()
                    .map(|g| gaps::gap_line(g.start_ms, g.end_ms, &g.reason)),
            );
            if transcript.segments.is_empty() && transcript.gaps.is_empty() {
                transcript.gaps.push(gaps::NO_SPEECH_GAP.to_string());
            }
            transcript.language = result.language;
            transcript.through_ms = through_ms;
            write_json(transcript_path, transcript)
        }
        Err(SttError::Cancelled) => bail!(cancelled()),
        // Provider errors name the provider and the HTTP status only, never
        // the key or a response body.
        Err(error) => bail!(
            "{}。录制已保存在本机，可在本地资料库重试。",
            error.to_string().trim_end_matches('.')
        ),
    }
}
