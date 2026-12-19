//! Local Ark settings. Only provider IDs and model IDs go to disk. The
//! desktop, CLI, dictation and meetings use the same two fixed routes.
use clipy_local_edition::settings::{
    KeyFile, ModelKey, ModelPreset, StoredModel, StoredSettings, StoredTranscription,
    TranscriptionKind, ARK_API_BASE, ARK_PLAN_BASE,
};
use serde::{Deserialize, Serialize};
use std::{
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
};
use tauri::{AppHandle, Manager, Runtime};

const DEFAULT_MODEL: &str = "doubao-seed-2-1-lite-260915";
static WRITE: parking_lot::Mutex<()> = parking_lot::const_mutex(());

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Provider {
    ArkAgentPlan,
    ArkApi,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub enum Slot {
    Plan,
    Api,
    Speech,
}

// This is the complete settings catalog. Keep transport and credentials
// allowlisted in native code. The webview never supplies URLs or keychain IDs.
const PROVIDERS: &[Provider] = &[Provider::ArkAgentPlan, Provider::ArkApi];
const ARK_MODELS: &[(&str, &str)] = &[
    (DEFAULT_MODEL, "豆包 Seed 2.1 Lite"),
    ("deepseek-v4-1-flash-261017", "DeepSeek V4.1 Flash"),
    ("glm-5-3-flash-260828", "GLM 5.3 Flash"),
];

struct Definition {
    name: &'static str,
    slots: &'static [Slot],
    models: &'static [(&'static str, &'static str)],
    speech: &'static str,
}

impl Provider {
    fn definition(self) -> Definition {
        let speech = "豆包流式语音识别 2.0 · 普通话（简体中文）";
        match self {
            Provider::ArkAgentPlan => Definition {
                name: "方舟 Agent Plan",
                slots: &[Slot::Plan],
                models: ARK_MODELS,
                speech,
            },
            Provider::ArkApi => Definition {
                name: "方舟 API",
                slots: &[Slot::Api, Slot::Speech],
                models: ARK_MODELS,
                speech,
            },
        }
    }

    fn required_keys(self) -> &'static [Slot] {
        self.definition().slots
    }
}

impl Slot {
    fn label(self) -> &'static str {
        match self {
            Slot::Plan => "Agent Plan API Key",
            Slot::Api => "方舟 API Key（文本）",
            Slot::Speech => "豆包语音 X-Api-Key",
        }
    }

    fn identity(self) -> (&'static str, &'static str, &'static str) {
        match self {
            Self::Plan => (
                "online.clipy.local.agent-plan",
                "ark-agent-plan",
                "ARK_AGENT_PLAN_API_KEY",
            ),
            Self::Api => ("online.clipy.local.ark-api", "ark-api", "ARK_API_KEY"),
            Self::Speech => (
                "online.clipy.local.ark-speech",
                "ark-speech",
                "ARK_TTS_X_API_KEY",
            ),
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Profile {
    provider: Provider,
    model: String,
    api_model: String,
}

impl Default for Profile {
    fn default() -> Self {
        Self {
            provider: Provider::ArkAgentPlan,
            model: DEFAULT_MODEL.into(),
            api_model: DEFAULT_MODEL.into(),
        }
    }
}

impl Profile {
    // A save is scoped to the selected provider. The active choice can
    // change only through an explicit activation, not by browsing or saving.
    fn update(&mut self, provider: Provider, model: &str, activate: bool) -> Result<(), String> {
        let model = model.trim();
        if !valid(provider, model) {
            return Err("请从列表中选择文本模型".into());
        }
        match provider {
            Provider::ArkAgentPlan => self.model = model.into(),
            Provider::ArkApi => self.api_model = model.into(),
        }
        if activate {
            self.provider = provider;
        }
        Ok(())
    }

    fn model_for(&self, provider: Provider) -> &str {
        match provider {
            Provider::ArkAgentPlan => &self.model,
            Provider::ArkApi => &self.api_model,
        }
    }

    fn settings(&self) -> StoredSettings {
        let model = self.model_for(self.provider);
        let base = match self.provider {
            Provider::ArkAgentPlan => ARK_PLAN_BASE,
            Provider::ArkApi => ARK_API_BASE,
        };
        StoredSettings {
            model: StoredModel {
                preset: ModelPreset::Custom,
                model: Some(model.to_owned()),
                base_url: Some(base.into()),
            },
            transcription: StoredTranscription {
                kind: match self.provider {
                    Provider::ArkAgentPlan => TranscriptionKind::AgentPlan,
                    Provider::ArkApi => TranscriptionKind::ArkApi,
                },
                local_model: None,
                model: Some(clipy_local_stt::providers::agent_plan::RESOURCE.into()),
            },
        }
    }
    fn validate(&self) -> Result<(), String> {
        if !valid(Provider::ArkAgentPlan, &self.model) || !valid(Provider::ArkApi, &self.api_model) {
            return Err("请从列表中选择文本模型".into());
        }
        Ok(())
    }
    fn parse(bytes: &[u8]) -> Result<Self, String> {
        // Old single-model profiles used Plan. A split configuration can
        // migrate only if both routes agree. Never guess a billing account.
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Legacy {
            model: String,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Split {
            text_provider: Provider,
            speech_provider: Provider,
            model: String,
            api_model: String,
        }
        let profile = if let Ok(p) = serde_json::from_slice::<Self>(bytes) {
            p
        } else if let Ok(p) = serde_json::from_slice::<Split>(bytes) {
            if p.text_provider != p.speech_provider {
                return Err(
                    "旧配置的语音和文本服务不同。请选择一套方舟服务并保存，之后再处理录制。".into(),
                );
            }
            Self {
                provider: p.text_provider,
                model: p.model,
                api_model: p.api_model,
            }
        } else if let Ok(p) = serde_json::from_slice::<Legacy>(bytes) {
            Self {
                model: p.model,
                ..Self::default()
            }
        } else {
            return Err("方舟配置无效，已停用远程处理。请重新保存配置。".into());
        };
        profile.validate()?;
        Ok(profile)
    }
}

fn valid(provider: Provider, id: &str) -> bool {
    provider.definition().models.iter().any(|(model, _)| *model == id)
}

fn path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|p| p.join("agent-plan.json"))
        .map_err(|_| "找不到应用数据目录".into())
}
fn read<R: Runtime>(app: &AppHandle<R>) -> Result<Profile, String> {
    match std::fs::read(path(app)?) {
        Ok(b) => Profile::parse(&b),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Profile::default()),
        Err(_) => Err("无法读取方舟配置，已停用远程处理".into()),
    }
}

pub fn settings<R: Runtime>(app: &AppHandle<R>) -> StoredSettings {
    read(app)
        .map(|p| p.settings())
        .unwrap_or_else(|_| StoredSettings {
            model: StoredModel::rules_only(),
            transcription: StoredTranscription {
                kind: TranscriptionKind::None,
                local_model: None,
                model: None,
            },
        })
}

#[cfg(target_os = "windows")]
fn dpapi(service: &str, save: bool) -> Command {
    use std::os::windows::process::CommandExt;
    let mut powershell = PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_default());
    powershell.push(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let mut cmd = Command::new(powershell);
    let action = if save {
        r#"$b=[Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd());
        [IO.File]::WriteAllBytes($p,[Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser'))"#
    } else {
        r#"$b=[IO.File]::ReadAllBytes($p);
        [Console]::Write([Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser')))"#
    };
    cmd.creation_flags(0x08000000).args(["-NoProfile", "-NonInteractive", "-Command",
        &format!(r#"$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security;
        $p=Join-Path $env:APPDATA 'online.clipy.local\{service}.dpapi'; {action}"#)]);
    cmd
}

fn stored_key(slot: Slot) -> Option<String> {
    let (service, account, _) = slot.identity();
    #[cfg(target_os = "macos")]
    let out = Command::new("/usr/bin/security")
        .args(["find-generic-password", "-a", account, "-s", service, "-w"]).output();
    #[cfg(target_os = "linux")]
    let out = Command::new("/usr/bin/secret-tool")
        .args(["lookup", "service", service, "account", account]).output();
    #[cfg(target_os = "windows")]
    let out = {
        let _ = account;
        let file = PathBuf::from(std::env::var_os("APPDATA")?).join("online.clipy.local")
            .join(format!("{service}.dpapi"));
        if !file.is_file() {
            return None;
        }
        dpapi(service, false).output()
    };
    let out = out.ok()?;
    if !out.status.success() { return None; }
    let key = String::from_utf8(out.stdout).ok()?.trim().to_owned();
    (!key.is_empty()).then_some(key)
}

fn credential(slot: Slot) -> Option<String> {
    if let Some(key) = stored_key(slot) {
        return Some(key);
    }
    let env = slot.identity().2;
    std::env::var(env)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

// Resolve from the same immutable settings snapshot as the transport, even
// when the user changes accounts between processing jobs.
pub fn keys(settings: &StoredSettings) -> KeyFile {
    resolve_keys(settings, credential)
}
fn resolve_keys(settings: &StoredSettings, get: impl Fn(Slot) -> Option<String>) -> KeyFile {
    let mut k = KeyFile::default();
    let (text, speech) = match (
        settings.model.base_url.as_deref(),
        settings.transcription.kind,
    ) {
        (Some(ARK_PLAN_BASE), TranscriptionKind::AgentPlan) => (Slot::Plan, Slot::Plan),
        (Some(ARK_API_BASE), TranscriptionKind::ArkApi) => (Slot::Api, Slot::Speech),
        _ => return k,
    };
    if let Some(key) = get(text) {
        k.model = Some(ModelKey {
            preset: ModelPreset::Custom,
            base_url: settings.model.base_url.clone().unwrap_or_default(),
            key,
        });
    }
    let audio_key = if speech == text {
        k.model.as_ref().map(|m| m.key.clone())
    } else {
        get(speech)
    };
    if let Some(key) = audio_key {
        k.transcription
            .insert(settings.transcription.kind.id().to_string(), key);
    }
    k
}

#[derive(Serialize)]
struct CredentialView {
    slot: Slot,
    label: &'static str,
    configured: bool,
}

#[derive(Serialize)]
struct ProviderView {
    id: Provider,
    name: &'static str,
    model: String,
    models: &'static [(&'static str, &'static str)],
    speech: &'static str,
    credentials: Vec<CredentialView>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    active_provider: Option<Provider>,
    providers: Vec<ProviderView>,
    error: Option<String>,
}

// The existing desktop/CLI profile format remains backward compatible.
// Only this adapter knows how stored model IDs map to catalog entries.
fn view(profile: Profile, error: Option<String>, configured: impl Fn(Slot) -> bool) -> State {
    let providers = PROVIDERS
        .iter()
        .map(|&id| {
            let spec = id.definition();
            ProviderView {
                id,
                name: spec.name,
                model: profile.model_for(id).to_owned(),
                models: spec.models,
                speech: spec.speech,
                credentials: spec
                    .slots
                    .iter()
                    .map(|&slot| CredentialView {
                        slot,
                        label: slot.label(),
                        configured: configured(slot),
                    })
                    .collect(),
            }
        })
        .collect();
    State {
        active_provider: error.is_none().then_some(profile.provider),
        providers,
        error,
    }
}

#[tauri::command]
pub fn get_agent_plan(app: AppHandle) -> State {
    let (profile, error) = match read(&app) {
        Ok(p) => (p, None),
        Err(e) => (Profile::default(), Some(e)),
    };
    view(profile, error, |slot| credential(slot).is_some())
}

/// Only the settings window can request a one-time reveal, with native owner
/// authentication. Never include the key in the normal get/save responses.
#[tauri::command]
pub async fn reveal_agent_plan_key(
    window: tauri::WebviewWindow,
    slot: Slot,
) -> Result<String, String> {
    if window.label() != crate::settings_window::LABEL || !window.is_focused().unwrap_or(false) {
        return Err("请在前台设置窗口中查看密钥".into());
    }
    #[cfg(target_os = "macos")]
    {
        extern "C" {
            fn clipy_authenticate_reveal() -> bool;
        }
        return tauri::async_runtime::spawn_blocking(move || {
            // SAFETY: no pointers cross the FFI boundary. The function blocks only this worker.
            if !unsafe { clipy_authenticate_reveal() } {
                return Err("已取消或未通过本机身份验证".to_string());
            }
            credential(slot).ok_or_else(|| "没有已保存的密钥".to_owned())
        })
        .await
        .map_err(|_| "无法验证身份".to_owned())?;
    }
    #[cfg(not(target_os = "macos"))]
    { let _ = slot; Err("此平台不支持查看已保存的密钥".into()) }
}

fn validate_key(key: &str) -> Result<(), String> {
    if key.len() < 8
        || key.len() > 512
        || !key
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.~+=/".contains(&c))
    {
        return Err("密钥格式不正确".into());
    }
    Ok(())
}
fn put_key(slot: Slot, key: &str) -> Result<(), String> {
    let (service, account, _) = slot.identity();
    // Use stdin, never a command-line argument, a history file or a log.
    #[cfg(target_os = "macos")]
    let (mut command, input) = {
        let mut command = Command::new("/usr/bin/security");
        command.arg("-i");
        (command, format!("add-generic-password -U -s {service} -a {account} -w \"{key}\"\n"))
    };
    #[cfg(target_os = "linux")]
    let (mut command, input) = {
        let mut command = Command::new("/usr/bin/secret-tool");
        command.args(["store", "--label=Clipy Local", "service", service, "account", account]);
        (command, key.to_owned())
    };
    #[cfg(target_os = "windows")]
    let (mut command, input) = {
        let _ = account;
        (dpapi(service, true), key.to_owned())
    };
    let failure = || "无法保存到系统凭据存储，请检查当前用户的密钥服务".to_string();
    let mut proc = command.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null())
        .spawn().map_err(|_| failure())?;
    proc.stdin.take().ok_or_else(failure)?.write_all(input.as_bytes()).map_err(|_| failure())?;
    if !proc.wait().map_err(|_| failure())?.success() || stored_key(slot).as_deref() != Some(key) {
        return Err(failure());
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum ProviderChange {
    Select {
        provider: Provider,
    },
    Save {
        provider: Provider,
        model: String,
        keys: std::collections::BTreeMap<Slot, String>,
        #[serde(default)]
        recover: bool,
    },
}

#[tauri::command]
pub fn save_agent_plan(
    window: tauri::WebviewWindow,
    app: AppHandle,
    change: ProviderChange,
) -> Result<State, String> {
    if window.label() != crate::settings_window::LABEL {
        return Err("请在设置中修改方舟配置".into());
    }
    let _guard = WRITE.lock();
    // Selection uses the last saved configuration and cannot write any
    // credentials. Saving only touches the provider open in the editor.
    let (profile, provider, changes) = match change {
        ProviderChange::Select { provider } => {
            let mut profile = read(&app)?;
            profile.provider = provider;
            (profile, provider, Vec::new())
        }
        ProviderChange::Save {
            provider,
            model,
            keys,
            recover,
        } => {
            let (mut profile, repair) = match read(&app) {
                Ok(saved) => (saved, false),
                Err(_) if recover => (Profile::default(), true),
                Err(e) => return Err(e),
            };
            profile.update(provider, &model, repair)?;
            let changes = keys
                .into_iter()
                .filter_map(|(slot, value)| {
                    let value = value.trim();
                    (!value.is_empty()).then(|| (slot, value.to_owned()))
                })
                .collect();
            (profile, provider, changes)
        }
    };
    for (slot, value) in &changes {
        if !provider.required_keys().contains(slot) {
            return Err("密钥与所选方舟服务不匹配，未保存。".into());
        }
        validate_key(value)?;
    }
    for &slot in provider.required_keys() {
        if !changes.iter().any(|(s, _)| *s == slot) && credential(slot).is_none() {
            return Err(match slot {
                Slot::Plan => "请填写 Agent Plan API Key",
                Slot::Api => "请填写方舟 API 文本密钥",
                Slot::Speech => "请填写语音服务 X-Api-Key",
            }
            .into());
        }
    }
    let file = path(&app)?;
    let tmp = file.with_extension("json.tmp");
    let bytes = serde_json::to_vec_pretty(&profile).map_err(|_| "无法序列化模型设置")?;
    for (slot, key) in changes {
        put_key(slot, &key)?;
    }
    crate::keychain::save(&tmp, &bytes).map_err(|_| "保存模型设置失败")?;
    std::fs::rename(tmp, file).map_err(|_| "更新模型设置失败")?;
    Ok(get_agent_plan(app))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_legacy_and_new_profiles() {
        let p = Profile::parse(br#"{"model":"doubao-seed-2-1-lite-260915"}"#).unwrap();
        assert_eq!(p.provider, Provider::ArkAgentPlan);
        assert_eq!(p.model, "doubao-seed-2-1-lite-260915");
        for s in [
            r#"{"model":"custom-ep-1"}"#,
            r#"{"model":"doubao-seed-2-1-lite-260915","url":"https://invalid"}"#,
            r#"{"model":"doubao-seed-2-1-lite-260915","apiModel":"doubao-seed-2-1-lite-260915","provider":"unknown"}"#,
            r#"{"model":"doubao-seed-2-1-lite-260915","apiModel":"doubao-seed-2-1-lite-260915","textProvider":"ark-agent-plan","speechProvider":"ark-api"}"#,
            r#"{"model":"doubao-seed-2-1-lite-260915","apiModel":"doubao-seed-2-1-lite-260915","provider":"ark-api","speechProvider":"ark-api"}"#,
            r#"{"model":"doubao-seed-2-1-lite-260915","textProvider":"ark-api"}"#,
            r#"{"model":"doubao-seed-2-1-lite-260915","apiModel":"doubao-seed-2-1-lite-260915","textProvider":"other","speechProvider":"ark-api"}"#,
        ] {
            assert!(Profile::parse(s.as_bytes()).is_err());
        }
        for s in ["custom-ep-1", "", "x/y", "http://invalid", "a\nb", "..:80"] {
            assert!(!valid(Provider::ArkApi, s));
        }
    }
    #[test]
    fn unified_profile_accepts_equal_legacy_routes_and_rejects_mixed_keys() {
        let old=br#"{"model":"doubao-seed-2-1-lite-260915","apiModel":"glm-5-3-flash-260828","textProvider":"ark-api","speechProvider":"ark-api"}"#;
        let p = Profile::parse(old).unwrap();
        assert_eq!(p.provider, Provider::ArkApi);
        assert_eq!(p.provider.required_keys(), &[Slot::Api, Slot::Speech]);
        let data = serde_json::to_value(&p).unwrap();
        assert_eq!(
            data,
            serde_json::json!({"model":"doubao-seed-2-1-lite-260915","apiModel":"glm-5-3-flash-260828","provider":"ark-api"})
        );
        assert_eq!(
            Profile::parse(&serde_json::to_vec(&p).unwrap())
                .unwrap()
                .provider,
            Provider::ArkApi
        );
        let plan = Profile::default();
        assert_eq!(plan.provider.required_keys(), &[Slot::Plan]);
        let mut mixed = plan.settings();
        mixed.transcription.kind = TranscriptionKind::ArkApi;
        let k = resolve_keys(&mixed, |_| {
            panic!("a mixed route must not read any credential")
        });
        assert!(k.model.is_none() && k.transcription.is_empty());
    }

    #[test]
    fn catalog_reports_only_credential_status_and_selection_cannot_carry_edits() {
        let state = view(Profile::default(), None, |slot| slot == Slot::Plan);
        let json = serde_json::to_value(&state).unwrap();
        assert_eq!(json["activeProvider"], "ark-agent-plan");
        assert_eq!(state.providers.len(), PROVIDERS.len());
        for p in state.providers {
            assert!(p.models.iter().any(|(id, _)| *id == p.model));
            assert_eq!(p.credentials.len(), p.id.required_keys().len());
            for field in p.credentials {
                assert_eq!(field.configured, field.slot == Slot::Plan);
                assert!(!json.to_string().contains(field.slot.identity().0));
            }
        }
        assert!(serde_json::from_str::<ProviderChange>(
            r#"{"action":"select","provider":"ark-api","model":"wrong","keys":{}}"#
        )
        .is_err());
        assert!(serde_json::from_str::<ProviderChange>(
            r#"{"action":"select","provider":"unknown"}"#
        )
        .is_err());
        assert!(serde_json::from_str::<ProviderChange>(
            r#"{"action":"save","provider":"ark-api","model":"m","keys":{"api":"example123"}}"#
        )
        .is_ok());
    }

    #[test]
    fn editing_a_provider_does_not_change_the_active_service_or_the_other_model() {
        let mut p = Profile::default();
        p.update(Provider::ArkApi, " glm-5-3-flash-260828 ", false).unwrap();
        let mut p = Profile::parse(&serde_json::to_vec(&p).unwrap()).unwrap();
        assert_eq!(p.api_model, "glm-5-3-flash-260828");
        assert_eq!(p.settings().model.model.as_deref(), Some(DEFAULT_MODEL));
        assert_eq!(
            p.settings().transcription.kind,
            TranscriptionKind::AgentPlan
        );
        assert!(p.update(Provider::ArkApi, "bad id", true).is_err());
        assert_eq!(p.provider, Provider::ArkAgentPlan);
        assert_eq!(p.api_model, "glm-5-3-flash-260828");
        p.update(Provider::ArkApi, "glm-5-3-flash-260828", true).unwrap();
        p.update(Provider::ArkAgentPlan, "deepseek-v4-1-flash-261017", false).unwrap();
        assert_eq!(p.settings().model.model.as_deref(), Some("glm-5-3-flash-260828"));
        assert_eq!(p.settings().transcription.kind, TranscriptionKind::ArkApi);
        p.update(Provider::ArkAgentPlan, "deepseek-v4-1-flash-261017", true).unwrap();
        assert_eq!(p.api_model, "glm-5-3-flash-260828");
        assert_eq!(p.settings().model.model.as_deref(), Some("deepseek-v4-1-flash-261017"));
        assert_eq!(
            p.settings().transcription.kind,
            TranscriptionKind::AgentPlan
        );
    }

    #[test]
    fn credentials_and_disclosures_follow_the_active_provider() {
        use clipy_local_edition::settings::{moment_provider, MomentProvider};
        for text in [Provider::ArkAgentPlan, Provider::ArkApi] {
            let p = Profile {
                provider: text,
                model: "doubao-seed-2-1-lite-260915".into(),
                api_model: "glm-5-3-flash-260828".into(),
            };
            let settings = p.settings();
            let k = resolve_keys(&settings, |slot| Some(slot.identity().2.into()));
            let (t, s) = match text {
                Provider::ArkAgentPlan => (Slot::Plan, Slot::Plan),
                Provider::ArkApi => (Slot::Api, Slot::Speech),
            };
            assert_eq!(k.model_key(&settings.model), Some(t.identity().2));
            assert_eq!(
                k.transcription_key(settings.transcription.kind),
                Some(s.identity().2)
            );
            assert_eq!(
                settings.model.model.as_deref(),
                Some(if text == Provider::ArkApi {
                    "glm-5-3-flash-260828"
                } else {
                    "doubao-seed-2-1-lite-260915"
                })
            );
            let MomentProvider::Ready { recipient, .. } = moment_provider(&settings, &k) else {
                panic!()
            };
            assert_eq!(
                recipient.name,
                if text == Provider::ArkApi {
                    "方舟 API"
                } else {
                    "方舟 Agent Plan"
                }
            );
            let missing = resolve_keys(&settings, |slot| {
                if slot == Slot::Plan {
                    Some("plan-only".into())
                } else {
                    None
                }
            });
            assert_eq!(
                missing.model_key(&settings.model).is_some(),
                text == Provider::ArkAgentPlan
            );
            assert_eq!(
                missing
                    .transcription_key(settings.transcription.kind)
                    .is_some(),
                text == Provider::ArkAgentPlan
            );
            if text == Provider::ArkApi {
                assert!(matches!(
                    moment_provider(&settings, &missing),
                    MomentProvider::Unusable { .. }
                ));
            }
        }
    }
}
