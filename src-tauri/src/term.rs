use crate::ssh::{self, ServerCfg};
use base64::Engine;
use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::io::{ErrorKind, Read, Write};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Runtime};

pub enum TermMsg {
    Data(Vec<u8>),
    Resize(u32, u32),
    Close,
}

pub const BUF_CAP: usize = 1 << 20;
const LINE_SEARCH: usize = 4096;
const LIBSSH2_ERROR_EAGAIN: i32 = -37;
const SGR_RESET: &[u8] = b"\x1b[0m";
const KEEPALIVE_EVERY: Duration = Duration::from_secs(15);

pub struct KeepAlive {
    every: Duration,
    next: Instant,
}

impl KeepAlive {
    pub fn new(every: Duration, now: Instant) -> Self {
        Self { every, next: now + every }
    }

    pub fn due(&self, now: Instant) -> bool {
        now >= self.next
    }

    pub fn sent(&mut self, now: Instant, wait: Option<Duration>) {
        self.next = now + wait.unwrap_or(self.every).max(Duration::from_secs(1));
    }
}

fn would_block(e: &ssh2::Error) -> bool {
    e.code() == ssh2::ErrorCode::Session(LIBSSH2_ERROR_EAGAIN)
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub struct OutBuf {
    data: VecDeque<u8>,
    cap: usize,
    seq: u64,
    dropped: bool,
}

impl OutBuf {
    pub fn new(cap: usize) -> Self {
        Self { data: VecDeque::new(), cap, seq: 0, dropped: false }
    }

    pub fn push(&mut self, chunk: &[u8]) -> u64 {
        self.seq += 1;
        if chunk.len() >= self.cap {
            self.dropped = self.dropped || !self.data.is_empty() || chunk.len() > self.cap;
            self.data.clear();
            self.data.extend(&chunk[chunk.len() - self.cap..]);
        } else {
            let over = (self.data.len() + chunk.len()).saturating_sub(self.cap);
            self.dropped = self.dropped || over > 0;
            self.data.drain(..over);
            self.data.extend(chunk);
        }
        self.seq
    }

    pub fn seq(&self) -> u64 {
        self.seq
    }

    pub fn snapshot(&self) -> (u64, Vec<u8>) {
        let all: Vec<u8> = self.data.iter().copied().collect();
        if !self.dropped {
            return (self.seq, all);
        }
        let mut start = all.iter().position(|b| b & 0xC0 != 0x80).unwrap_or(all.len());
        let head = &all[start..all.len().min(start + LINE_SEARCH)];
        if let Some(i) = head.iter().position(|&b| b == b'\n') {
            start += i + 1;
        }
        let mut out = Vec::with_capacity(SGR_RESET.len() + all.len() - start);
        out.extend_from_slice(SGR_RESET);
        out.extend_from_slice(&all[start..]);
        (self.seq, out)
    }
}

pub struct TermState {
    buf: OutBuf,
    alive: bool,
    error: Option<String>,
    started: u64,
}

pub struct Term {
    tx: Sender<TermMsg>,
    state: Arc<Mutex<TermState>>,
}

impl Term {
    pub fn send(&self, m: TermMsg) {
        self.tx.send(m).ok();
    }
}

pub type TermMap = Arc<Mutex<HashMap<String, Term>>>;

#[derive(Serialize, Clone)]
struct OutEvent {
    seq: u64,
    data: String,
}

#[derive(Serialize)]
pub struct Attached {
    seq: u64,
    started: u64,
    data: String,
    alive: bool,
    error: Option<String>,
}

pub fn attach(terms: &TermMap, id: &str) -> Option<Attached> {
    let state = terms.lock().unwrap().get(id)?.state.clone();
    let st = state.lock().unwrap();
    let (seq, bytes) = st.buf.snapshot();
    Some(Attached {
        seq,
        started: st.started,
        data: base64::engine::general_purpose::STANDARD.encode(bytes),
        alive: st.alive,
        error: st.error.clone(),
    })
}

pub fn close(terms: &TermMap, id: &str) {
    if let Some(t) = terms.lock().unwrap().remove(id) {
        t.send(TermMsg::Close);
    }
}

pub fn prune(terms: &TermMap, keep: &[String]) -> usize {
    let mut map = terms.lock().unwrap();
    let gone: Vec<String> = map.keys().filter(|k| !keep.contains(k)).cloned().collect();
    for k in &gone {
        if let Some(t) = map.remove(k) {
            t.send(TermMsg::Close);
        }
    }
    gone.len()
}

pub fn close_all(terms: &TermMap) {
    for (_, t) in terms.lock().unwrap().drain() {
        t.send(TermMsg::Close);
    }
}

pub fn open<R: Runtime>(
    app: AppHandle<R>,
    terms: TermMap,
    cfg: ServerCfg,
    id: String,
    cols: u32,
    rows: u32,
) -> bool {
    let (tx, rx) = mpsc::channel();
    let state = Arc::new(Mutex::new(TermState {
        buf: OutBuf::new(BUF_CAP),
        alive: true,
        error: None,
        started: now_ms(),
    }));
    {
        let mut map = terms.lock().unwrap();
        if let Some(t) = map.get(&id) {
            if t.state.lock().unwrap().alive {
                return false;
            }
        }
        map.insert(id.clone(), Term { tx, state: state.clone() });
    }
    thread::spawn(move || {
        let b64 = base64::engine::general_purpose::STANDARD;
        let result: Result<(), String> = (|| {
            ssh::ensure_current(&cfg)?;
            let sess = ssh::connect(&cfg)?;
            let mut ch = sess.channel_session().map_err(|e| e.to_string())?;
            ch.request_pty("xterm-256color", None, Some((cols, rows, 0, 0)))
                .map_err(|e| e.to_string())?;
            ch.shell().map_err(|e| e.to_string())?;
            let _ = app.emit(&format!("term-ready-{id}"), ());
            sess.set_blocking(false);
            let mut buf = [0u8; 16384];
            let mut pending: Vec<u8> = Vec::new();
            let mut ka = KeepAlive::new(KEEPALIVE_EVERY, Instant::now());
            loop {
                let now = Instant::now();
                if ka.due(now) {
                    match sess.keepalive_send() {
                        Ok(secs) => ka.sent(now, Some(Duration::from_secs(secs as u64))),
                        Err(e) if would_block(&e) => {}
                        Err(e) => return Err(e.to_string()),
                    }
                }
                while let Ok(m) = rx.try_recv() {
                    match m {
                        TermMsg::Data(d) => pending.extend_from_slice(&d),
                        TermMsg::Resize(c, r) => {
                            let _ = ch.request_pty_size(c, r, None, None);
                        }
                        TermMsg::Close => return Ok(()),
                    }
                }
                if !pending.is_empty() {
                    match ch.write(&pending) {
                        Ok(n) => {
                            pending.drain(..n);
                        }
                        Err(e) if e.kind() == ErrorKind::WouldBlock => {}
                        Err(e) => return Err(e.to_string()),
                    }
                }
                let mut got = false;
                match ch.read(&mut buf) {
                    Ok(0) => return Ok(()),
                    Ok(n) => {
                        got = true;
                        let seq = state.lock().unwrap().buf.push(&buf[..n]);
                        let _ = app.emit(
                            &format!("term-out-{id}"),
                            OutEvent { seq, data: b64.encode(&buf[..n]) },
                        );
                    }
                    Err(e) if e.kind() == ErrorKind::WouldBlock => {}
                    Err(e) => return Err(e.to_string()),
                }
                if ch.eof() {
                    return Ok(());
                }
                if !got && pending.is_empty() {
                    thread::sleep(Duration::from_millis(12));
                }
            }
        })();
        let error = result.err();
        {
            let mut st = state.lock().unwrap();
            st.alive = false;
            st.error = error.clone();
        }
        let _ = app.emit(&format!("term-closed-{id}"), error);
    });
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seq_grows_per_chunk() {
        let mut b = OutBuf::new(16);
        assert_eq!(b.seq(), 0);
        assert_eq!(b.push(b"ab"), 1);
        assert_eq!(b.push(b"cd"), 2);
        assert_eq!(b.snapshot(), (2, b"abcd".to_vec()));
    }

    #[test]
    fn oldest_bytes_are_dropped() {
        let mut b = OutBuf::new(4);
        b.push(b"abc");
        b.push(b"de");
        assert_eq!(b.snapshot(), (2, [SGR_RESET, b"bcde"].concat()));
    }

    #[test]
    fn oversized_chunk_keeps_tail() {
        let mut b = OutBuf::new(4);
        b.push(b"xy");
        b.push(b"0123456");
        assert_eq!(b.snapshot(), (2, [SGR_RESET, b"3456"].concat()));
    }

    #[test]
    fn exact_fit_and_empty_snapshot() {
        let mut b = OutBuf::new(3);
        assert_eq!(b.snapshot(), (0, Vec::new()));
        b.push(b"abc");
        assert_eq!(b.snapshot().1, b"abc".to_vec());
        b.push(b"d");
        assert_eq!(b.snapshot().1, [SGR_RESET, b"bcd"].concat());
    }

    #[test]
    fn untouched_buffer_has_no_reset_prefix() {
        let mut b = OutBuf::new(8);
        b.push(b"abcdefgh");
        assert_eq!(b.snapshot().1, b"abcdefgh".to_vec());
        b.push(b"i");
        assert!(b.snapshot().1.starts_with(SGR_RESET));
    }

    #[test]
    fn cut_never_starts_inside_a_utf8_char() {
        let mut b = OutBuf::new(7);
        b.push("ab\u{43f}\u{440}\u{438}".as_bytes());
        b.push("\u{432}".as_bytes());
        let (_, out) = b.snapshot();
        let text = String::from_utf8(out[SGR_RESET.len()..].to_vec()).expect("valid utf8");
        assert_eq!(text, "\u{440}\u{438}\u{432}");
    }

    #[test]
    fn cut_starts_at_a_line_boundary_when_one_is_near() {
        let mut b = OutBuf::new(16);
        b.push(b"0123 half line\nsecond ok");
        b.push(b"!");
        let (_, out) = b.snapshot();
        assert_eq!(out, [SGR_RESET, b"second ok!"].concat());
    }

    #[test]
    fn line_search_is_bounded() {
        let mut b = OutBuf::new(LINE_SEARCH * 3);
        let mut chunk = vec![b'x'; LINE_SEARCH * 2 + 10];
        chunk.push(b'\n');
        chunk.extend(std::iter::repeat(b'y').take(LINE_SEARCH));
        b.push(&chunk);
        let (_, out) = b.snapshot();
        assert!(out.starts_with(SGR_RESET));
        assert!(out[SGR_RESET.len()..].iter().take(10).all(|&c| c == b'x'));
    }

    #[test]
    fn keepalive_waits_then_fires() {
        let t0 = Instant::now();
        let mut k = KeepAlive::new(Duration::from_secs(15), t0);
        assert!(!k.due(t0 + Duration::from_secs(14)));
        assert!(k.due(t0 + Duration::from_secs(15)));
        k.sent(t0 + Duration::from_secs(15), Some(Duration::from_secs(10)));
        assert!(!k.due(t0 + Duration::from_secs(24)));
        assert!(k.due(t0 + Duration::from_secs(25)));
        k.sent(t0 + Duration::from_secs(25), Some(Duration::ZERO));
        assert!(!k.due(t0 + Duration::from_millis(25_500)));
        k.sent(t0 + Duration::from_secs(30), None);
        assert!(k.due(t0 + Duration::from_secs(45)));
    }

    fn fake(alive: bool, started: u64) -> (Term, mpsc::Receiver<TermMsg>) {
        let (tx, rx) = mpsc::channel();
        let state = Arc::new(Mutex::new(TermState {
            buf: OutBuf::new(8),
            alive,
            error: None,
            started,
        }));
        (Term { tx, state }, rx)
    }

    #[test]
    fn attach_returns_start_time() {
        let terms: TermMap = Arc::new(Mutex::new(HashMap::new()));
        let (t, _rx) = fake(true, 1_700_000_000_123);
        terms.lock().unwrap().insert("t".into(), t);
        assert_eq!(attach(&terms, "t").unwrap().started, 1_700_000_000_123);
        assert!(now_ms() > 1_700_000_000_000);
    }

    #[test]
    fn prune_closes_only_unlisted_terms() {
        let terms: TermMap = Arc::new(Mutex::new(HashMap::new()));
        let (a, rxa) = fake(true, 1);
        let (b, rxb) = fake(false, 2);
        let (c, rxc) = fake(true, 3);
        terms.lock().unwrap().insert("a".into(), a);
        terms.lock().unwrap().insert("b".into(), b);
        terms.lock().unwrap().insert("c".into(), c);
        assert_eq!(prune(&terms, &["a".to_string()]), 2);
        assert!(matches!(rxb.try_recv(), Ok(TermMsg::Close)));
        assert!(matches!(rxc.try_recv(), Ok(TermMsg::Close)));
        assert!(rxa.try_recv().is_err());
        let keys: Vec<String> = terms.lock().unwrap().keys().cloned().collect();
        assert_eq!(keys, vec!["a".to_string()]);
        assert_eq!(prune(&terms, &["a".to_string()]), 0);
    }

    #[test]
    fn unknown_id_is_harmless() {
        let terms: TermMap = Arc::new(Mutex::new(HashMap::new()));
        assert!(attach(&terms, "x").is_none());
        close(&terms, "x");
        close_all(&terms);
    }

    #[test]
    fn attach_reports_state_and_close_all_signals() {
        let terms: TermMap = Arc::new(Mutex::new(HashMap::new()));
        let (tx, rx) = mpsc::channel();
        let state = Arc::new(Mutex::new(TermState {
            buf: OutBuf::new(8),
            alive: false,
            error: Some("boom".into()),
            started: 5,
        }));
        state.lock().unwrap().buf.push(b"hi");
        terms.lock().unwrap().insert("t".into(), Term { tx, state });
        let a = attach(&terms, "t").unwrap();
        assert_eq!(a.seq, 1);
        assert_eq!(a.data, "aGk=");
        assert!(!a.alive);
        assert_eq!(a.error.as_deref(), Some("boom"));
        close_all(&terms);
        assert!(matches!(rx.try_recv(), Ok(TermMsg::Close)));
        assert!(terms.lock().unwrap().is_empty());
    }
}
