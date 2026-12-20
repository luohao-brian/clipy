//! Use the same Ark profile for the recorder and bridge.
use clipy_local_edition::settings::{
    to_dto, KeyFile, LocalModelId, LocalModelStatusDto, LocalSettingsDto, StoredSettings,
};
#[cfg(target_os = "linux")]
use clipy_local_edition::settings::{transcription_plan, TranscriptionPlan};
use tauri::{AppHandle, Runtime};

/// What `settings.json` holds, or the defaults.
pub(crate) fn load_settings<R: Runtime>(app: &AppHandle<R>) -> StoredSettings {
    crate::agent_plan::settings(app)
}

/// Linux Dictate (`talk.rs`): the model Clipy Local's transcription
/// settings use, when they are set to a model on this computer and it is
/// installed. `None` for a provider (dictated words never leave the
/// computer), for Off, for a model not downloaded, and in the official app.
#[cfg(target_os = "linux")]
pub(crate) fn local_dictation_model<R: Runtime>(
    app: &AppHandle<R>,
) -> Option<clipy_local_stt::LocalModelId> {
    if crate::edition::CLOUD {
        return None;
    }
    match transcription_plan(&load_settings(app)) {
        TranscriptionPlan::Local(model) => {
            let model = model.to_stt();
            clipy_local_stt::model_status(model, None)
                .installed
                .then_some(model)
        }
        _ => None,
    }
}

pub(crate) fn load_keys(settings: &StoredSettings) -> KeyFile {
    crate::agent_plan::keys(settings)
}

#[tauri::command]
pub fn get_local_settings(app: AppHandle) -> Result<LocalSettingsDto, String> {
    let settings = load_settings(&app);
    Ok(to_dto(&settings, &load_keys(&settings)))
}

#[tauri::command]
pub fn local_model_status() -> Vec<LocalModelStatusDto> {
    LocalModelId::ALL
        .iter()
        .map(|&id| LocalModelStatusDto::new(id, downloads::installed(id), downloads::running(id)))
        .collect()
}

#[tauri::command]
pub async fn download_local_model(app: AppHandle, model: LocalModelId) -> Result<(), String> {
    downloads::download(app, model).await
}

#[tauri::command]
pub fn cancel_local_model_download(model: LocalModelId) {
    downloads::cancel(model);
}

#[tauri::command]
pub async fn remove_local_model(model: LocalModelId) -> Result<(), String> {
    downloads::remove(model).await
}

/// Model downloads on Windows and Linux, through
/// `clipy_local_stt::download_model`.
#[cfg(any(target_os = "windows", target_os = "linux"))]
mod downloads {
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use clipy_local_edition::settings::{
        LocalModelId, LocalModelProgressDto, EVENT_LOCAL_MODEL_PROGRESS,
    };
    use clipy_local_stt::{CancelToken, SttError};
    use tauri::{AppHandle, Emitter, Runtime};
    use tokio::sync::watch;

    /// At most this often while bytes arrive; stage changes always go out.
    const PROGRESS_EVERY: Duration = Duration::from_millis(250);

    type Outcome = Option<Result<(), String>>;

    struct Job {
        cancel: CancelToken,
        done: watch::Receiver<Outcome>,
        /// Progress in tenths of a percent.
        permille: AtomicU32,
    }

    static JOBS: parking_lot::Mutex<BTreeMap<LocalModelId, Arc<Job>>> =
        parking_lot::const_mutex(BTreeMap::new());

    pub(super) fn installed(model: LocalModelId) -> bool {
        clipy_local_stt::model_status(model.to_stt(), None).installed
    }

    pub(super) fn running(model: LocalModelId) -> bool {
        JOBS.lock().contains_key(&model)
    }

    pub(super) fn cancel(model: LocalModelId) {
        if let Some(job) = JOBS.lock().get(&model) {
            job.cancel.cancel();
        }
    }

    pub(super) fn percent(model: LocalModelId) -> Option<u32> {
        JOBS.lock()
            .get(&model)
            .map(|job| job.permille.load(Ordering::Relaxed) / 10)
    }

    pub(super) async fn remove(model: LocalModelId) -> Result<(), String> {
        if running(model) {
            return Err("Cancel the download before removing the model.".into());
        }
        // Deleting a few hundred MB is file-system work: off the async runtime.
        tauri::async_runtime::spawn_blocking(move || {
            clipy_local_stt::remove_model(model.to_stt(), None)
        })
        .await
        .map_err(|_| "The model could not be removed.".to_string())?
        .map_err(|error| match error {
            SttError::ModelBusy(message) => message,
            other => format!("The model could not be removed: {other}"),
        })?;
        tracing::info!(model = model.id(), "local transcription model removed");
        Ok(())
    }

    /// Start the download, or join the one already running for `model`.
    pub(super) async fn download<R: Runtime>(
        app: AppHandle<R>,
        model: LocalModelId,
    ) -> Result<(), String> {
        let mut done = {
            let mut jobs = JOBS.lock();
            match jobs.get(&model) {
                Some(job) => job.done.clone(),
                None => {
                    let (tx, rx) = watch::channel(None);
                    let cancel = CancelToken::new();
                    let job = Arc::new(Job {
                        cancel: cancel.clone(),
                        done: rx.clone(),
                        permille: AtomicU32::new(0),
                    });
                    jobs.insert(model, job.clone());
                    let thread_app = app.clone();
                    let spawned = std::thread::Builder::new()
                        .name("clipy-model-download".into())
                        .spawn(move || run(thread_app, model, cancel, tx, job));
                    if spawned.is_err() {
                        jobs.remove(&model);
                        return Err("Could not start the download.".into());
                    }
                    rx
                }
            }
        };
        loop {
            // Cloned out first: the borrow guard must not live across an await.
            let current: Outcome = done.borrow().clone();
            if let Some(outcome) = current {
                return outcome;
            }
            if done.changed().await.is_err() {
                // The download thread ended without an answer (it panicked):
                // forget the job so the next call can start again.
                JOBS.lock()
                    .retain(|id, job| *id != model || job.done.has_changed().is_ok());
                let last: Outcome = done.borrow().clone();
                return last.unwrap_or_else(|| Err("The download stopped unexpectedly.".into()));
            }
        }
    }

    fn run<R: Runtime>(
        app: AppHandle<R>,
        model: LocalModelId,
        cancel: CancelToken,
        tx: watch::Sender<Outcome>,
        job: Arc<Job>,
    ) {
        let mut last_sent: Option<Instant> = None;
        let mut last_stage = None;
        let result = clipy_local_stt::download_model(
            model.to_stt(),
            None,
            &mut |fraction| {
                job.permille
                    .store((fraction.clamp(0.0, 1.0) * 1000.0) as u32, Ordering::Relaxed);
                let progress = LocalModelProgressDto::running(model, fraction);
                let due = last_sent.is_none_or(|at| at.elapsed() >= PROGRESS_EVERY);
                if due || last_stage != Some(progress.stage) {
                    last_sent = Some(Instant::now());
                    last_stage = Some(progress.stage);
                    let _ = app.emit(EVENT_LOCAL_MODEL_PROGRESS, progress);
                }
            },
            &cancel,
        );
        let outcome = match result {
            Ok(_) => {
                let _ = app.emit(
                    EVENT_LOCAL_MODEL_PROGRESS,
                    LocalModelProgressDto::installed(model),
                );
                Ok(())
            }
            Err(error) => {
                // Download errors name the model and what went wrong, never a
                // response body; nothing here is a key.
                let message = match error {
                    SttError::Cancelled => "The download was cancelled.".to_string(),
                    other => other.to_string(),
                };
                tracing::warn!(model = model.id(), "model download failed: {message}");
                let _ = app.emit(
                    EVENT_LOCAL_MODEL_PROGRESS,
                    LocalModelProgressDto::failed(model, message.clone()),
                );
                Err(message)
            }
        };
        // Removed before the answer goes out, so a call that arrives after
        // it starts afresh (and finds the model installed at once).
        JOBS.lock().remove(&model);
        let _ = tx.send(Some(outcome));
    }
}

/// Local recordings use Ark. On macOS there are no downloads here. The
/// WebView shows the model rows on Windows and Linux only.
#[cfg(not(any(target_os = "windows", target_os = "linux")))]
mod downloads {
    use clipy_local_edition::settings::LocalModelId;
    use tauri::{AppHandle, Runtime};

    pub(super) fn installed(_model: LocalModelId) -> bool {
        false
    }

    pub(super) fn running(_model: LocalModelId) -> bool {
        false
    }

    pub(super) fn cancel(_model: LocalModelId) {}

    pub(super) fn percent(_model: LocalModelId) -> Option<u32> {
        None
    }

    pub(super) async fn remove(_model: LocalModelId) -> Result<(), String> {
        Err(
            "This Mac transcribes on the device with Apple Speech, so there is no model to remove."
                .into(),
        )
    }

    pub(super) async fn download<R: Runtime>(
        _app: AppHandle<R>,
        _model: LocalModelId,
    ) -> Result<(), String> {
        Err("Local recordings use Ark. No model download is required.".into())
    }
}
