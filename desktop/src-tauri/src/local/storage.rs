//! Snapshot the preference at capture start. Only the worker for that fresh
//! capture may remove its fixed output. Listing, upgrades and retries never do.
use super::{
    click_frames, edition, read_interactions, write_arec, write_json, Moment, Status, Transcript,
    marks_section, NarrationNote, AGENT_MARKS, FRAME_GAPS,
};
use anyhow::{ensure, Context, Result};
use clipy_local_edition::{
    disclosure::SpokenOutcome,
    transcript::{NO_AUDIO_GAP, NO_SPEECH_GAP},
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};
use tauri::{AppHandle, Emitter, Manager, Runtime};

const FILE: &str = "recording-storage.json";

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Light,
    Full,
}

fn preference(path: &Path) -> Result<Mode> {
    match fs::read(path) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && !path.is_symlink() => Ok(Mode::Light),
        Err(e) => Err(e.into()),
    }
}

pub(crate) fn current<R: Runtime>(app: &AppHandle<R>) -> Mode {
    app.path()
        .app_data_dir()
        .ok()
        .and_then(|dir| preference(&dir.join(FILE)).ok())
        .unwrap_or(Mode::Full)
}

#[tauri::command]
pub fn get_recording_storage(app: AppHandle) -> Mode {
    current(&app)
}

#[tauri::command]
pub fn set_recording_storage(app: AppHandle, mode: Mode) -> Result<(), String> {
    let root = app.path().app_data_dir().map_err(|e| e.to_string())?;
    write_json(&root.join(FILE), &mode).map_err(|e| e.to_string())?;
    let _ = app.emit("recording-storage-changed", ());
    Ok(())
}

fn read<T: DeserializeOwned>(path: &Path) -> Result<T> {
    ensure!(fs::symlink_metadata(path)?.is_file(), "文件类型异常");
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}

fn verify_video(dir: &Path, metadata: &Value) -> Result<()> {
    let video = dir.join("recording.mp4");
    let stat = fs::symlink_metadata(&video)?;
    ensure!(
        fs::symlink_metadata(dir)?.is_dir()
            && stat.is_file()
            && stat.len() > 0
            && metadata["file_path"] == json!(video)
            && metadata["bytes"] == stat.len(),
        "原片或文件大小发生变化"
    );
    ensure!(
        metadata["recording_id"].is_string() && metadata["duration_ms"].as_u64().unwrap_or(0) > 0,
        "录制信息不完整"
    );
    Ok(())
}

struct Evidence {
    transcript: Transcript,
    interactions: Value,
    frames: Vec<Value>,
}

// Do not infer success from "ready": selection can fall back to rules and
// decoding can skip a bad frame while still delivering a useful document.
fn verify(dir: &Path, meta: &Value) -> Result<Evidence> {
    verify_video(dir, meta)?;
    ensure!(meta["captureWarning"].is_null(), "采集异常");
    let capture: Value = read(&dir.join("capture.json"))?;
    for key in ["recording_id", "file_path", "bytes", "duration_ms"] {
        ensure!(capture[key] == meta[key], "封存信息不一致");
    }
    for marker in [
        FRAME_GAPS,
        "processing-diagnostic.json",
        "cancelled",
        "capture-interrupted",
        "transcript.live.json",
    ] {
        ensure!(!dir.join(marker).try_exists()?, "处理未完成或存在缺帧");
    }
    let duration = meta["duration_ms"].as_u64().unwrap();
    let transcript: Transcript = read(&dir.join("transcript.json"))?;
    ensure!(transcript.through_ms >= duration, "转写未覆盖录制时长");
    let disclosure = edition::read_disclosure(dir);
    ensure!(
        matches!(disclosure.spoken, Some(SpokenOutcome::Answered { .. }))
            || (matches!(disclosure.spoken, Some(SpokenOutcome::NoTranscript))
                && transcript.segments.is_empty()),
        "选帧服务未成功完成"
    );
    let silent = disclosure.audio.is_empty()
        && transcript
            .gaps
            .iter()
            .any(|s| s == NO_AUDIO_GAP || s == NO_SPEECH_GAP);
    ensure!(
        transcript
            .gaps
            .iter()
            .all(|s| silent && (s == NO_AUDIO_GAP || s == NO_SPEECH_GAP)),
        "转写存在缺口"
    );
    if !silent {
        ensure!(
            transcript.segments.iter().any(|s| s["text"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty())),
            "未识别到有效语音"
        );
        let words: Vec<Value> = read(&dir.join("speech-words.json"))?;
        ensure!(!words.is_empty(), "缺少逐词时间戳");
    }
    let doc = fs::read_to_string(dir.join("recording.arec"))?;
    ensure!(
        doc.contains("\n- Status: Complete\n")
            && doc.contains("\n## Transcript\n")
            && doc.contains("[transcript.json](transcript.json)"),
        "AREC 不完整"
    );
    if dir.join(AGENT_MARKS).try_exists()? {
        let notes: Vec<NarrationNote> = read(&dir.join(AGENT_MARKS))?;
        ensure!(doc.contains(&marks_section(&notes)), "标记与 AREC 不一致");
    }
    for s in &transcript.segments {
        let text = s["text"]
            .as_str()
            .context("转写文本缺失")?
            .replace(['\n', '\r'], " ");
        ensure!(
            s["startMs"].is_u64()
                && s["endMs"].is_u64()
                && !text.trim().is_empty()
                && doc.contains(&format!("> {}–{} ms: {}", s["startMs"], s["endMs"], text)),
            "转写与 AREC 不一致"
        );
    }
    let interactions = read_interactions(dir)?;
    ensure!(interactions["events"].is_array(), "缺少操作记录");
    let moments: Vec<Moment> = read(&dir.join("moments.json"))?;
    let frames: Vec<Value> = read(&dir.join("frames.json"))?;
    let mut gaps = Vec::new();
    let jobs = click_frames::plan(&moments, &interactions, duration, &mut gaps);
    ensure!(
        gaps.is_empty() && !frames.is_empty() && frames.len() == jobs.len(),
        "缺少关键画面"
    );
    ensure!(
        fs::symlink_metadata(dir.join("frames"))?.is_dir(),
        "截图目录异常"
    );
    let mut by_name = std::collections::HashMap::new();
    for frame in &frames {
        let name = frame["frame"].as_str().context("缺少截图路径")?;
        ensure!(by_name.insert(name, frame).is_none(), "截图路径重复");
    }
    for job in jobs {
        let frame = by_name
            .remove(job.filename.as_str())
            .context("缺少预期截图")?;
        let mut expected = json!({"frameTimeMs":frame["frameTimeMs"]});
        ensure!(
            frame["frameTimeMs"].is_number()
                && frame["frameAtMs"] == job.at
                && job.annotate(&mut expected)
                && frame["clickPhase"] == expected["clickPhase"]
                && frame["clickAtMs"] == expected["clickAtMs"],
            "关键画面时间不匹配"
        );
        let path = dir.join(&job.filename);
        ensure!(
            doc.contains(&format!("]({})", job.filename)) && fs::symlink_metadata(&path)?.is_file(),
            "截图引用无效"
        );
        image::load_from_memory_with_format(&fs::read(path)?, image::ImageFormat::Jpeg)
            .context("截图解码失败")?;
    }
    Ok(Evidence {
        transcript,
        interactions,
        frames,
    })
}

fn save_ready(dir: &Path, status: &Status, metadata: &Value) -> Result<()> {
    write_json(&dir.join("metadata.json"), metadata)?;
    write_json(&dir.join("status.json"), status)
}

/// Write and check the final document, indexes and ready checkpoint before
/// unlinking. No fallible processing step follows the unlink. Roll back the
/// document when publication or deletion fails. Never follow a path from JSON.
fn compact(dir: &Path, cancel: &AtomicBool, status: &Status, full: &Value) -> Result<()> {
    let evidence = verify(dir, full)?;
    let checkpoint: Value = read(&dir.join("capture.json"))?;
    let info_path = dir.join("recording.record-info.json");
    let info: Option<Value> = info_path
        .try_exists()?
        .then(|| read(&info_path))
        .transpose()?;
    let mut light = full.clone();
    light["videoRetained"] = json!(false);
    light["sourceVideoBytes"] = full["bytes"].clone();
    for key in ["file_path", "bytes", "mediaType", "storageWarning"] {
        light.as_object_mut().unwrap().remove(key);
    }
    let render = |meta: &Value| {
        write_arec(
            dir,
            meta,
            &evidence.transcript,
            &evidence.interactions,
            &evidence.frames,
            "Complete",
        )
    };
    let publish = || -> Result<()> {
        render(&light)?;
        let doc = fs::read_to_string(dir.join("recording.arec"))?;
        ensure!(
            doc.contains("- Storage: light")
                && !doc.contains("[recording.mp4](recording.mp4)")
                && evidence
                    .frames
                    .iter()
                    .all(|f| doc.contains(&format!("]({})", f["frame"].as_str().unwrap()))),
            "轻量文档校验失败"
        );
        if let Some(mut index) = info.clone() {
            // Keep the capture dimensions but remove the editor's media link.
            let files = index["files"]
                .as_array_mut()
                .context("录制文件索引不完整")?;
            for file in files {
                if file["filename"] == "recording.mp4" {
                    file.as_object_mut().unwrap().remove("filename");
                    file["retained"] = json!(false);
                }
            }
            if let Some(audio) = index["audio"].as_object_mut() {
                audio.insert("embeddedInMainVideo".into(), json!(false));
                if let Some(names) = audio
                    .get_mut("screenCharmFileNames")
                    .and_then(Value::as_object_mut)
                {
                    names.remove("screen");
                }
            }
            write_json(&info_path, &index)?;
        }
        write_json(&dir.join("capture.json"), &light)?;
        save_ready(dir, status, &light)?;
        verify_video(dir, full)?;
        ensure!(
            !cancel.load(Ordering::SeqCst) && !dir.join("cancelled").try_exists()?,
            "已取消"
        );
        fs::remove_file(dir.join("recording.mp4")).context("清理原片失败")?;
        Ok(())
    };
    if let Err(e) = publish() {
        let restore_info = info.map(|index| write_json(&info_path, &index)).transpose();
        let restore = write_json(&dir.join("capture.json"), &checkpoint);
        render(full)?;
        restore?;
        restore_info?;
        return Err(e);
    }
    Ok(())
}

pub(crate) fn settle(
    dir: &Path,
    mode: Mode,
    cancel: &AtomicBool,
    status: &mut Status,
    meeting_done: bool,
) -> Result<()> {
    let mut meta: Value = read(&dir.join("metadata.json"))?;
    if meeting_done {
        ensure!(
            meta["videoRetained"] == true
                && meta["storageMode"] == "light"
                && dir.join(clipy_local_meetings::model::NOTES_FILE).is_file(),
            "会议资料尚未就绪"
        );
        status.updated_at_ms = super::now_ms()?;
    }
    ensure!(meta.is_object(), "录制信息损坏");
    meta.as_object_mut().unwrap().remove("storageWarning");
    meta["storageMode"] = json!(mode);
    meta["videoRetained"] = json!(true);
    if mode == Mode::Light && (meeting_done || !crate::meetings::has_tracks(dir)) {
        match compact(dir, cancel, status, &meta) {
            Ok(()) => return Ok(()),
            Err(error) => {
                tracing::warn!("keeping the original video: {error:#}");
                let reason = format!("已保留原片（{error}）");
                meta["storageWarning"] = json!(reason);
                status.message = reason;
            }
        }
    }
    save_ready(dir, status, &meta)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Result<(tempfile::TempDir, Status)> {
        let tmp = tempfile::tempdir()?;
        let d = tmp.path();
        let meta = json!({"file_path": d.join("recording.mp4"),"bytes":5,"duration_ms":3000,"recording_id":"take"});
        fs::write(d.join("recording.mp4"), b"movie")?;
        write_json(
            &d.join("recording.record-info.json"),
            &json!({"files":[{"type":"screen","filename":"recording.mp4"}]}),
        )?;
        for f in ["metadata.json", "capture.json"] {
            write_json(&d.join(f), &meta)?;
        }
        let t = Transcript {
            through_ms: 3000,
            gaps: vec![NO_SPEECH_GAP.into()],
            ..Default::default()
        };
        let events = json!({"events":[{"kind":"down","time_ms":1000,"button":1},{"kind":"up","time_ms":1050,"button":1}]});
        let moments = vec![Moment {
            timestamp_ms: 1000,
            source: Some("click".into()),
            ..Default::default()
        }];
        let mut frames = Vec::new();
        fs::create_dir(d.join("frames"))?;
        for job in click_frames::plan(&moments, &events, 3000, &mut Vec::new()) {
            let mut f = json!({"frame":job.filename,"frameAtMs":job.at,"frameTimeMs":job.at});
            assert!(job.annotate(&mut f));
            image::RgbImage::new(4, 3).save(d.join(&job.filename))?;
            frames.push(f);
        }
        write_json(&d.join("moments.json"), &moments)?;
        write_json(&d.join("recording.cursor.json"), &events)?;
        write_json(&d.join("transcript.json"), &t)?;
        write_json(&d.join("frames.json"), &frames)?;
        edition::update_disclosure(d, |r| r.spoken = Some(SpokenOutcome::NoTranscript))?;
        write_arec(d, &meta, &t, &events, &frames, "Complete")?;
        let status = serde_json::from_value(
            json!({"id":"take","stage":"ready","message":"ok","directory":d,"arec_path":d.join("recording.arec")}),
        )?;
        Ok((tmp, status))
    }

    #[test]
    fn only_a_missing_preference_defaults_to_light() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let path = tmp.path().join(FILE);
        assert_eq!(preference(&path)?, Mode::Light);
        for mode in [Mode::Full, Mode::Light] {
            write_json(&path, &mode)?;
            assert_eq!(preference(&path)?, mode);
        }
        fs::write(&path, "bad")?;
        assert!(preference(&path).is_err());
        Ok(())
    }

    #[test]
    fn complete_light_is_readable_and_full_keeps_movie() -> Result<()> {
        for mode in [Mode::Light, Mode::Full] {
            let (tmp, mut status) = fixture()?;
            let d = tmp.path();
            settle(d, mode, &AtomicBool::new(false), &mut status, false)?;
            let movie = mode == Mode::Full;
            assert_eq!(
                d.join("recording.mp4").exists(),
                movie,
                "{}",
                status.message
            );
            assert_eq!(
                fs::read_to_string(d.join("recording.arec"))?.contains("recording.mp4"),
                movie
            );
            let viewer = serde_json::to_value(super::super::viewer::read_in_dir(d, "take")?)?;
            assert_eq!(viewer["lightweight"], !movie);
            assert_eq!(
                fs::read_to_string(d.join("recording.record-info.json"))?.contains("recording.mp4"),
                movie
            );
            assert_eq!(viewer["videoPath"].is_string(), movie);
            assert_eq!(viewer["frames"].as_array().unwrap().len(), 2);
            assert_eq!(viewer["clickCount"], 1);
            assert_eq!(super::super::prepare_local_retry(d).is_ok(), movie);
        }
        Ok(())
    }

    #[test]
    fn any_gap_or_bad_asset_preserves_replay_and_marks_the_warning() -> Result<()> {
        for fault in [
            "decode",
            "pair",
            "failed",
            "gap",
            "plan",
            "empty",
            "partial",
            "mic",
            "cancel",
            "cursor",
            "time",
            "checkpoint",
            "missing",
        ] {
            let (tmp, mut status) = fixture()?;
            let d = tmp.path();
            match fault {
                "decode" => fs::write(d.join("frames/000000001000-before.jpg"), b"invalid")?,
                "missing" => fs::remove_file(d.join("frames/000000001000-after.jpg"))?,
                "cursor" => fs::remove_file(d.join("recording.cursor.json"))?,
                "pair" | "time" => {
                    let mut frames: Vec<Value> = read(&d.join("frames.json"))?;
                    if fault == "pair" {
                        frames.pop();
                    } else {
                        frames[1]["frameTimeMs"] = json!(1010);
                    }
                    write_json(&d.join("frames.json"), &frames)?;
                }
                "failed" => fs::write(d.join("processing-diagnostic.json"), b"{}")?,
                "gap" => fs::write(d.join(FRAME_GAPS), b"[]")?,
                "plan" => edition::update_disclosure(d, |r| {
                    r.spoken = Some(SpokenOutcome::NotConfigured)
                })?,
                "empty" => write_json(
                    &d.join("transcript.json"),
                    &Transcript {
                        through_ms: 3000,
                        ..Default::default()
                    },
                )?,
                "partial" => fs::write(d.join("recording.arec"), b"Partial")?,
                "checkpoint" => fs::write(d.join("capture.json"), b"{}")?,
                "mic" => {
                    let mut m: Value = read(&d.join("metadata.json"))?;
                    m["captureWarning"] = json!("mic");
                    write_json(&d.join("metadata.json"), &m)?;
                }
                "cancel" => (),
                _ => unreachable!(),
            }
            settle(
                d,
                Mode::Light,
                &AtomicBool::new(fault == "cancel"),
                &mut status,
                false,
            )?;
            assert_eq!(fs::read(d.join("recording.mp4"))?, b"movie", "{fault}");
            assert!(status.message.contains("已保留原片"), "{fault}");
            if fault != "partial" {
                assert!(
                    fs::read_to_string(d.join("recording.arec"))?
                        .contains("[recording.mp4](recording.mp4)"),
                    "{fault}"
                );
            }
            assert_eq!(
                read::<Value>(&d.join("metadata.json"))?["videoRetained"],
                true
            );
        }
        Ok(())
    }
}
