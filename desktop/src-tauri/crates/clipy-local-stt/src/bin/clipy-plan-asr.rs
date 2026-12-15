//! Shared CLI adapter. stdin is 16 kHz mono PCM, stdout is the timed transcript.
use clipy_local_stt::{providers::agent_plan, CancelToken};
use std::io::{self, Read};
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let (backend, key_name) = match std::env::args().nth(1).as_deref() {
        None | Some("ark-agent-plan") => (agent_plan::Backend::AgentPlan, "ARK_AGENT_PLAN_API_KEY"),
        Some("ark-api") => (agent_plan::Backend::ArkApi, "ARK_TTS_X_API_KEY"),
        _ => return Err("不支持的方舟语音服务".into()),
    };
    let key = std::env::var(key_name).map_err(|_| "未配置所选语音服务的密钥")?;
    let mut raw = Vec::new();
    io::stdin().read_to_end(&mut raw)?;
    if raw.len() % 2 != 0 {
        return Err("音频数据不完整".into());
    }
    let pcm: Vec<_> = raw
        .chunks_exact(2)
        .map(|s| i16::from_le_bytes([s[0], s[1]]) as f32 / 32768.)
        .collect();
    drop(raw);
    let t = agent_plan::transcribe_detailed(backend, &pcm, &key, &CancelToken::new())?;
    serde_json::to_writer(io::stdout(), &t)?;
    Ok(())
}
