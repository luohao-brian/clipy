//! Compatibility types for the shared audio capture code. The Agent Plan build
//! never opens a separate live stream while the dictation key is held. An
//! uninhabited type makes it impossible to construct a feed by accident.
pub(crate) enum Feed {}
pub(crate) enum Stream {}

impl Feed {
    pub(crate) fn send(&self, _: &[f32]) {
        match *self {}
    }
}

impl Stream {
    pub(crate) fn allow(&self) {
        match *self {}
    }
    pub(crate) fn abort(self) {
        match self {}
    }
    #[cfg(not(target_os = "macos"))]
    pub(crate) async fn heard(self) -> Outcome {
        match self {}
    }
}

#[cfg(not(target_os = "macos"))]
pub(crate) enum Outcome {
    Heard(crate::dictation::ModelHeard),
    Failed,
    Slow,
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn start(_: &tauri::AppHandle) -> Option<(Feed, Stream)> {
    None
}

pub(crate) fn system_locale() -> Option<String> {
    Some("zh-CN".into())
}
