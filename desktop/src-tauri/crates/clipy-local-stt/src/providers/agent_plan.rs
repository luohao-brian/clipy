//! Doubao streaming ASR 2.0 via the selected Ark account. Only audio enters this channel.
//! This client opens the exact endpoint directly and never follows redirects.
use crate::{CancelToken, Result, Segment, SttError, Transcript};
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    time::Duration,
};
use tokio::time::{sleep, timeout};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};

pub mod live;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Backend {
    AgentPlan,
    ArkApi,
}
impl Backend {
    fn url(self) -> &'static str {
        match self {
            Self::AgentPlan => "wss://openspeech.bytedance.com/api/v3/plan/sauc/bigmodel_nostream",
            Self::ArkApi => "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_nostream",
        }
    }
    pub fn id(self) -> &'static str {
        match self {
            Self::AgentPlan => "ark-agent-plan",
            Self::ArkApi => "ark-api",
        }
    }
}
pub const RESOURCE: &str = "volc.seedasr.sauc.duration";
const SAMPLES_PER_MS: usize = 16;
const FRAME: usize = 200 * SAMPLES_PER_MS;
const LIMIT: u64 = 4 * 1024 * 1024;
fn error(reason: &str) -> SttError {
    SttError::Engine(format!("方舟语音识别：{reason}"))
}

fn packet(kind: u8, seq: i32, data: &[u8]) -> Result<Message> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(data)?;
    let body = encoder.finish()?;
    let mut msg = vec![0x11, (kind << 4) | if seq < 0 { 3 } else { 1 }, 0x11, 0];
    msg.extend(seq.to_be_bytes());
    msg.extend((body.len() as u32).to_be_bytes());
    msg.extend(body);
    Ok(Message::Binary(msg.into()))
}

fn response(bytes: &[u8]) -> Result<(bool, Value)> {
    let malformed = || error("响应格式不正确");
    if bytes.len() < 4 || bytes[0] >> 4 != 1 || bytes[0] & 15 == 0 {
        return Err(malformed());
    }
    let flags = bytes[1] & 15;
    let mut cursor = usize::from(bytes[0] & 15) * 4 + if flags & 1 == 1 { 4 } else { 0 };
    let mut number = || -> Result<u32> {
        let n = bytes.get(cursor..cursor + 4).ok_or_else(malformed)?;
        cursor += 4;
        Ok(u32::from_be_bytes(n.try_into().map_err(|_| malformed())?))
    };
    match bytes[1] >> 4 {
        15 => return Err(error(&format!("服务错误 {}", number()?))),
        9 => {}
        _ => return Err(malformed()),
    }
    let len = number()? as usize;
    let data = bytes.get(cursor..cursor + len).ok_or_else(malformed)?;
    if len as u64 > LIMIT {
        return Err(malformed());
    }
    let mut plain = Vec::new();
    match bytes[2] & 15 {
        0 => plain.extend_from_slice(data),
        1 => {
            GzDecoder::new(data)
                .take(LIMIT + 1)
                .read_to_end(&mut plain)
                .map_err(|_| malformed())?;
        }
        _ => return Err(malformed()),
    }
    if plain.len() as u64 > LIMIT {
        return Err(malformed());
    }
    let value = if plain.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&plain).map_err(|_| malformed())?
    };
    Ok((flags & 2 != 0, value))
}

/// The recorder consumes sentence timestamps. Keep the word boundaries as
/// additional local evidence, without adding them to the model prompt.
#[derive(serde::Serialize, Debug)]
pub struct Recognition {
    #[serde(flatten)]
    pub transcript: Transcript,
    pub words: Vec<Segment>,
}

fn full_request() -> Value {
    json!({
        "user": {"uid": "clipy-local"},
        "audio": {"format":"pcm", "codec":"raw", "rate":16000, "bits":16, "channel":1},
        "request": {"model_name":"bigmodel", "language":"zh-CN", "enable_itn":true,
            "enable_punc":true, "show_utterances":true, "show_words":true}
    })
}

/// A muted screen recording may still contain an AAC track of digital zero.
/// This check runs before any connection (and before the disclosure is written).
pub fn is_silent(pcm: &[f32]) -> bool {
    pcm.iter().all(|sample| sample.abs() <= 1.0 / 32768.0)
}

fn timed(v: &Value, duration: u64) -> Option<Segment> {
    let start_ms = v["start_time"].as_u64()?;
    let end_ms = v["end_time"].as_u64()?.min(duration);
    let text = v["text"].as_str()?.trim();
    (start_ms < end_ms && !text.is_empty()).then(|| Segment {
        start_ms,
        end_ms,
        text: text.into(),
    })
}

/// Streaming finals can contain several sentences in one utterance, or add
/// punctuation absent from the utterance list. The planner sees sentence
/// times only. Split at measured word boundaries when the entire text aligns.
fn timed_sentences(text: &str, words: &[Segment]) -> Option<Vec<Segment>> {
    let mut chars = text.char_indices().filter(|(_, c)| c.is_alphanumeric());
    let mut sentences = Vec::new();
    let mut start = 0;
    let mut start_ms = None;
    let mut last_end = 0;
    let mut last_byte = 0;
    for word in words {
        let mut letters = word.text.chars().filter(|c| c.is_alphanumeric()).peekable();
        if letters.peek().is_none() {
            continue;
        }
        if word.start_ms < last_end || word.start_ms >= word.end_ms {
            return None;
        }
        let mut first = true;
        for letter in letters {
            let (at, c) = chars.next()?;
            if !c.eq_ignore_ascii_case(&letter) {
                return None;
            }
            if first {
                let between = &text[last_byte..at];
                if let Some(begin) = start_ms {
                    if between.contains(['。', '！', '？', '!', '?'])
                        || (between.starts_with('.') && between.contains(char::is_whitespace))
                    {
                        sentences.push(Segment {
                            start_ms: begin,
                            end_ms: last_end,
                            text: text[start..at].trim().to_owned(),
                        });
                        start = at;
                        start_ms = None;
                    }
                }
                start_ms.get_or_insert(word.start_ms);
                first = false;
            }
            last_byte = at + c.len_utf8();
        }
        last_end = word.end_ms;
    }
    if sentences.is_empty() || chars.next().is_some() {
        return None;
    }
    sentences.push(Segment {
        start_ms: start_ms?,
        end_ms: last_end,
        text: text[start..].trim().to_owned(),
    });
    Some(sentences)
}

fn final_result(backend: Backend, body: &Value, duration: u64) -> Result<Recognition> {
    let r = &body["result"];
    let text = r["text"]
        .as_str()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| error("未返回最终识别文字，原始录制已保留"))?;
    let mut segments = Vec::new();
    let mut words = Vec::new();
    for utterance in r["utterances"].as_array().into_iter().flatten() {
        let first_word = words.len();
        words.extend(
            utterance["words"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|v| timed(v, duration)),
        );
        if let Some(s) = timed(utterance, duration) {
            if let Some(parts) = timed_sentences(&s.text, &words[first_word..]) {
                segments.extend(parts);
            } else {
                segments.push(s);
            }
        }
    }
    // Never lose the provider's complete final text to a partial timeline.
    let combined: String = segments.iter().map(|s| s.text.as_str()).collect();
    let compact = |s: &str| s.chars().filter(|c| !c.is_whitespace()).collect::<String>();
    if compact(&combined) != compact(text) {
        segments = timed_sentences(text, &words).unwrap_or_else(|| {
            vec![Segment {
                start_ms: 0,
                end_ms: duration,
                text: text.to_owned(),
            }]
        });
    }
    Ok(Recognition {
        transcript: Transcript {
            segments,
            engine: format!("{}:{RESOURCE}", backend.id()),
            language: Some("zh".into()),
            gaps: vec![],
        },
        words,
    })
}

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect(url: &'static str, key: &str, options: Value) -> Result<Socket> {
    let mut req = url.into_client_request().map_err(|_| error("地址错误"))?;
    for (k, v) in [
        ("x-api-key", key),
        ("x-api-resource-id", RESOURCE),
        ("x-api-request-id", &uuid::Uuid::new_v4().to_string()),
        ("x-api-sequence", "-1"),
    ] {
        req.headers_mut()
            .insert(k, v.parse().map_err(|_| error("凭据格式不正确"))?);
    }
    let (mut ws, _) = timeout(
        Duration::from_secs(15),
        tokio_tungstenite::connect_async(req),
    )
    .await
    .map_err(|_| error("连接超时"))?
    .map_err(|e| match e {
        tokio_tungstenite::tungstenite::Error::Http(r) => {
            error(&format!("握手失败 HTTP {}", r.status().as_u16()))
        }
        _ => error("无法建立加密连接"),
    })?;
    let disconnected = || error("连接中断");
    ws.send(packet(1, 1, options.to_string().as_bytes())?)
        .await
        .map_err(|_| disconnected())?;
    Ok(ws)
}

async fn recognize(backend: Backend, pcm: &[f32], key: &str) -> Result<Recognition> {
    let disconnected = || error("连接中断");
    let mut ws = connect(backend.url(), key, full_request()).await?;
    // Do not start upload until the full client request is acknowledged.
    loop {
        match ws
            .next()
            .await
            .ok_or_else(disconnected)?
            .map_err(|_| disconnected())?
        {
            Message::Binary(data) => {
                if response(&data)?.0 {
                    return Err(error("服务在确认阶段提前结束"));
                }
                break;
            }
            Message::Close(_) => return Err(disconnected()),
            _ => continue,
        }
    }
    let (mut tx, mut rx) = ws.split();
    let send = async {
        let count = pcm.len().div_ceil(FRAME);
        for (i, s) in pcm.chunks(FRAME).enumerate() {
            let seq = (i as i32 + 2) * if i + 1 == count { -1 } else { 1 };
            let bytes: Vec<u8> = s
                .iter()
                .flat_map(|f| ((f.clamp(-1., 1.) * 32768.).round() as i16).to_le_bytes())
                .collect();
            tx.send(packet(2, seq, &bytes)?)
                .await
                .map_err(|_| disconnected())?;
            if i + 1 < count {
                sleep(Duration::from_millis(200)).await;
            }
        }
        Ok::<_, SttError>(())
    };
    let receive = async {
        let duration = pcm.len().div_ceil(SAMPLES_PER_MS) as u64;
        while let Some(message) = rx.next().await {
            match message.map_err(|_| disconnected())? {
                Message::Binary(data) => {
                    let (done, body) = response(&data)?;
                    if done {
                        return final_result(backend, &body, duration);
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
        Err(disconnected())
    };
    let (_, result) = tokio::try_join!(send, receive)?;
    Ok(result)
}

pub fn transcribe(
    backend: Backend,
    pcm: &[f32],
    key: &str,
    cancel: &CancelToken,
) -> Result<Transcript> {
    transcribe_detailed(backend, pcm, key, cancel).map(|r| r.transcript)
}

/// One connection per audio track. Audio-only packets cover 200 ms each.
/// Never treat a transport error, early close or an interim hypothesis as success.
pub fn transcribe_detailed(
    backend: Backend,
    pcm: &[f32],
    key: &str,
    cancel: &CancelToken,
) -> Result<Recognition> {
    cancel.check()?;
    if is_silent(pcm) {
        return Ok(Recognition {
            transcript: Transcript {
                segments: Vec::new(),
                engine: "silence".into(),
                language: Some("zh".into()),
                gaps: vec![crate::Gap {
                    start_ms: 0,
                    end_ms: pcm.len().div_ceil(SAMPLES_PER_MS) as u64,
                    reason: "静音音轨，已跳过语音识别".into(),
                }],
            },
            words: Vec::new(),
        });
    }
    if key.trim().is_empty() {
        return Err(error("请先配置密钥"));
    }
    let _ = rustls::crypto::ring::default_provider().install_default();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let seconds = pcm.len().div_ceil(16000) as u64;
    // Allow for scheduling drift on long recordings while still bounding a stalled connection.
    let budget = Duration::from_secs(seconds + seconds / 5 + 45);
    rt.block_on(async {
        tokio::select! {
            result = timeout(budget, recognize(backend, pcm, key)) => result.map_err(|_|error("等待结果超时"))?,
            _ = async { while !cancel.is_cancelled() { sleep(Duration::from_millis(150)).await; } } =>
                Err(SttError::Cancelled),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ark_routes_have_independent_endpoints_and_engine_ids() {
        for (backend, prefix) in [(Backend::AgentPlan, "plan/"), (Backend::ArkApi, "")] {
            assert_eq!(
                backend.url(),
                format!("wss://openspeech.bytedance.com/api/v3/{prefix}sauc/bigmodel_nostream")
            );
            let result = final_result(backend, &json!({"result":{"text":"你好"}}), 400).unwrap();
            assert_eq!(
                result.transcript.engine,
                format!("{}:{RESOURCE}", backend.id())
            );
        }
    }

    #[test]
    fn wire_and_timeline() {
        let options = full_request();
        assert_eq!(options["request"]["language"], "zh-CN");
        assert_eq!(options["request"]["show_words"], true);
        assert!(options["audio"].get("language").is_none());
        assert_eq!(FRAME * 2, 6400);
        let audio = packet(2, -4, &[0, 0]).unwrap().into_data();
        assert_eq!(&audio[..4], &[0x11, 0x23, 0x11, 0]);
        assert_eq!(&audio[4..8], &(-4i32).to_be_bytes());
        let payload = json!({"result":{"text":"保存","utterances":[{"start_time":123,"end_time":989,"text":"保存",
            "words":[{"text":"保","start_time":123,"end_time":550},{"text":"存","start_time":550,"end_time":989}]}]}});
        let p = packet(9, -3, payload.to_string().as_bytes()).unwrap();
        let (last, body) = response(&p.into_data()).unwrap();
        assert!(last);
        let r = final_result(Backend::AgentPlan, &body, 900).unwrap();
        assert_eq!(
            (
                r.transcript.segments[0].start_ms,
                r.transcript.segments[0].end_ms
            ),
            (123, 900)
        );
        assert_eq!(r.words[1].end_ms, 900);
        assert!(response(&[0x11, 0x92, 0x11, 0, 0, 0, 0, 30]).is_err());
        assert!(final_result(
            Backend::ArkApi,
            &json!({"result":{"utterances":[{"text":"只有草稿"}]}}),
            900
        )
        .is_err());
    }

    #[test]
    fn merged_live_sentences_use_word_times_with_or_without_utterance_punctuation() {
        let text = "请看蓝块。现在看红块！最后看绿块。";
        for utterance in [text, "请看蓝块现在看红块最后看绿块"] {
            let body = json!({"result":{"text":text, "utterances":[{
                "text":utterance,"start_time":0,"end_time":17000,"words":[
                    {"text":"请看","start_time":120,"end_time":620},
                    {"text":"蓝块","start_time":620,"end_time":3500},
                    {"text":"现在看","start_time":5012,"end_time":6012},
                    {"text":"红块","start_time":6012,"end_time":9900},
                    {"text":"最后看","start_time":10972,"end_time":11972},
                    {"text":"绿块","start_time":11972,"end_time":15400}
                ]
            }]}});
            let result = final_result(Backend::AgentPlan, &body, 17000).unwrap();
            let parts: Vec<_> = result
                .transcript
                .segments
                .iter()
                .map(|s| (s.start_ms, s.end_ms, s.text.as_str()))
                .collect();
            assert_eq!(
                parts,
                [
                    (120, 3500, "请看蓝块。"),
                    (5012, 9900, "现在看红块！"),
                    (10972, 15400, "最后看绿块。"),
                ]
            );
            assert_eq!(result.words.len(), 6);
        }
    }

    #[test]
    fn unreliable_word_times_preserve_the_original_utterance() {
        let text = "库存不足。提交成功。";
        for (last, ms) in [("提交", 2400), ("删除成功", 2400), ("提交成功", 500)] {
            let body = json!({"result":{"text":text,"utterances":[{
                "text":text,"start_time":90,"end_time":4100,"words":[
                    {"text":"库存不足","start_time":200,"end_time":1800},
                    {"text":last,"start_time":ms,"end_time":4000}
                ]
            }]}});
            let result = final_result(Backend::AgentPlan, &body, 4300).unwrap();
            assert_eq!(
                result.transcript.segments,
                [Segment {
                    text: text.to_string(),
                    start_ms: 90,
                    end_ms: 4100
                }]
            );
        }
    }

    #[test]
    fn silence_is_a_local_gap_but_not_a_provider_success() {
        let r = transcribe(Backend::ArkApi, &[0.0; 1600], "", &CancelToken::new()).unwrap();
        assert!(r.segments.is_empty());
        assert_eq!(r.engine, "silence");
        assert_eq!(r.gaps[0].end_ms, 100);
        assert!(!is_silent(&[0.0, 0.0005]));
        assert!(transcribe(Backend::ArkApi, &[0.1; 8], "", &CancelToken::new()).is_err());
    }
}
