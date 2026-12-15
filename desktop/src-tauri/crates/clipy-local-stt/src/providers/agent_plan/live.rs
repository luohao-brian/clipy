//! One bounded pipe per take. The mixer never waits for a network or disk operation.
//! Only recorded samples count towards timestamps, including across a wall-clock pause.
use super::*;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tokio::sync::mpsc;

const PACKET: usize = FRAME * 3; // 200 ms at the mixer's 48 kHz
const WAIT: Duration = Duration::from_secs(15);

struct Block {
    pts: u64,
    samples: Vec<f32>,
}

pub struct Feed {
    tx: mpsc::Sender<Block>,
    failed: Arc<AtomicBool>,
    pending: Vec<f32>,
    next: Option<u64>,
}

pub struct Input {
    rx: mpsc::Receiver<Block>,
    failed: Arc<AtomicBool>,
}

pub fn channel() -> (Feed, Input) {
    let (tx, rx) = mpsc::channel(50); // 10 s, under 2 MiB of queued PCM
    let failed = Arc::new(AtomicBool::new(false));
    (
        Feed {
            tx,
            failed: failed.clone(),
            pending: Vec::with_capacity(PACKET),
            next: None,
        },
        Input { rx, failed },
    )
}

impl Feed {
    pub fn push(&mut self, mut samples: &[f32], pts: u64) {
        if self.tx.is_closed() || self.failed.load(Ordering::Relaxed) {
            return;
        }
        if let Some(next) = self.next {
            if next != pts {
                // A real gap must not silently shift every later word. The mixer
                // normally fills gaps before this point. Retry uses the sealed MP4.
                self.failed.store(true, Ordering::Release);
                return;
            }
        }
        while !samples.is_empty() {
            let n = samples.len().min(PACKET - self.pending.len());
            self.pending.extend_from_slice(&samples[..n]);
            self.next = Some(self.next.unwrap_or(pts) + n as u64);
            samples = &samples[n..];
            if self.pending.len() == PACKET {
                self.flush();
            }
        }
    }

    fn flush(&mut self) {
        if self.pending.is_empty() {
            return;
        }
        let pts = self.next.unwrap() - self.pending.len() as u64;
        let samples = std::mem::replace(&mut self.pending, Vec::with_capacity(PACKET));
        if self.tx.try_send(Block { pts, samples }).is_err() {
            self.failed.store(true, Ordering::Release);
        }
    }
}

impl Drop for Feed {
    fn drop(&mut self) {
        self.flush();
    }
}

fn url(backend: Backend) -> &'static str {
    match backend {
        Backend::AgentPlan => "wss://openspeech.bytedance.com/api/v3/plan/sauc/bigmodel_async",
        Backend::ArkApi => "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async",
    }
}

fn audio_packet(seq: i32, block: &Block) -> Result<Message> {
    let bytes: Vec<u8> = block
        .samples
        .chunks(3)
        .flat_map(|group| {
            let sample = group.iter().sum::<f32>() / group.len() as f32;
            ((sample.clamp(-1., 1.) * 32768.).round() as i16).to_le_bytes()
        })
        .collect();
    packet(2, seq, &bytes)
}

impl Input {
    fn check(&self) -> Result<()> {
        if self.failed.load(Ordering::Acquire) {
            return Err(error("实时音频积压或时间不连续，请从本地录制重试"));
        }
        Ok(())
    }

    async fn next_voiced(&mut self) -> Result<Option<Block>> {
        while let Some(block) = self.rx.recv().await {
            self.check()?;
            if !is_silent(&block.samples) {
                return Ok(Some(block));
            }
        }
        self.check()?;
        Ok(None)
    }

    // Keep just one packet for the final negative sequence number. Close an
    // idle session on pause instead of sending (and billing) synthetic silence.
    async fn session(
        &mut self,
        backend: Backend,
        key: &str,
        first: Block,
        partial: &mut impl FnMut(&str),
    ) -> Result<Recognition> {
        let mut options = full_request();
        options["request"]["enable_nonstream"] = json!(true);
        let ws = timeout(WAIT, connect(url(backend), key, options))
            .await
            .map_err(|_| error("连接超时"))??;
        let (mut tx, mut rx) = ws.split();
        let offset = first.pts / 48;
        let mut pending = first;
        let mut seq = 2;
        let mut last = String::new();
        let mut end = None;
        let mut deadline = tokio::time::Instant::now() + Duration::from_secs(4);
        loop {
            self.check()?;
            tokio::select! {
                next = tokio::time::timeout_at(deadline, self.rx.recv()), if end.is_none() => {
                    let next = next.ok().flatten();
                    self.check()?;
                    let signed = if next.is_some() { seq } else { -seq };
                    timeout(WAIT, tx.send(audio_packet(signed, &pending)?)).await
                        .map_err(|_| error("发送超时"))?.map_err(|_| error("发送中断"))?;
                    if let Some(block) = next {
                        pending = block;
                        seq += 1;
                        deadline = tokio::time::Instant::now() + Duration::from_secs(4);
                    } else {
                        end = Some((pending.pts + pending.samples.len() as u64).div_ceil(48));
                        deadline = tokio::time::Instant::now() + WAIT;
                    }
                }
                _ = tokio::time::sleep_until(deadline), if end.is_some() => return Err(error("等待最终转写超时")),
                message = rx.next() => {
                    let data = match message {
                        Some(Ok(Message::Binary(data))) => data,
                        Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                        _ => return Err(error("实时连接中断")),
                    };
                    let (done, body) = response(&data)?;
                    if done {
                        let until = end.ok_or_else(|| error("服务提前结束"))?;
                        let mut result = final_result(backend, &body, until - offset)?;
                        for segment in result.transcript.segments.iter_mut().chain(&mut result.words) {
                            segment.start_ms += offset;
                            segment.end_ms += offset;
                        }
                        return Ok(result);
                    }
                    if let Some(text) = body["result"]["text"].as_str().filter(|t| !t.is_empty() && *t != last) {
                        partial(text);
                        last = text.to_owned();
                    }
                }
            }
        }
    }

    /// No credentials, disclosure or network required for a silent recording.
    /// Never publish a partial hypothesis as a completed transcript.
    pub async fn recognize(
        mut self,
        cancel: &AtomicBool,
        authorize: impl FnOnce() -> Result<(Backend, String)>,
        mut partial: impl FnMut(&str),
    ) -> Result<Option<Recognition>> {
        let run = async {
            let Some(first) = self.next_voiced().await? else {
                return Ok(None);
            };
            if cancel.load(Ordering::SeqCst) {
                return Err(SttError::Cancelled);
            }
            let (backend, key) = authorize()?;
            let _ = rustls::crypto::ring::default_provider().install_default();
            let mut result = self.session(backend, &key, first, &mut partial).await?;
            while let Some(first) = self.next_voiced().await? {
                let part = self.session(backend, &key, first, &mut partial).await?;
                result.transcript.segments.extend(part.transcript.segments);
                result.words.extend(part.words);
            }
            Ok(Some(result))
        };
        tokio::select! {
            biased;
            _ = async { while !cancel.load(Ordering::SeqCst) { sleep(Duration::from_millis(100)).await; } } => Err(SttError::Cancelled),
            result = run => result,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_cancel_and_overflow_do_not_authorize() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let cancel = AtomicBool::new(false);
        let (mut tx, rx) = channel();
        tx.push(&[0.; 321], 480);
        drop(tx);
        assert!(rt
            .block_on(rx.recognize(&cancel, || panic!(), |_| panic!()))
            .unwrap()
            .is_none());
        let (mut tx, rx) = channel();
        for _ in 0..51 {
            tx.push(&[1.; PACKET], tx.next.unwrap_or(0));
        }
        assert!(rt
            .block_on(rx.recognize(&cancel, || panic!(), |_| panic!()))
            .is_err());
        let (_tx, rx) = channel();
        assert!(matches!(
            rt.block_on(rx.recognize(&AtomicBool::new(true), || panic!(), |_| panic!())),
            Err(SttError::Cancelled)
        ));
    }

    #[test]
    fn bounded_packets_keep_final_samples_and_reject_gaps() {
        let (mut tx, mut rx) = channel();
        tx.push(&[1.; 120], 48);
        tx.push(&[0.; PACKET], 168);
        drop(tx);
        let first = rx.rx.try_recv().unwrap();
        let last = rx.rx.try_recv().unwrap();
        assert_eq!((first.pts, first.samples.len()), (48, PACKET));
        assert_eq!((last.pts, last.samples.len()), (48 + PACKET as u64, 120));
        assert!(rx.check().is_ok());
        let (mut tx, rx) = channel();
        tx.push(&[0.; 10], 0);
        tx.push(&[1.; 10], 11);
        assert!(rx.check().is_err());
        assert!(url(Backend::AgentPlan).contains("/plan/sauc/"));
        assert!(!url(Backend::ArkApi).contains("/plan/"));
    }
}
