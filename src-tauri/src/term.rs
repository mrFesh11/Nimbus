use crate::ssh::{self, ServerCfg};
use base64::Engine;
use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::io::{ErrorKind, Read, Write};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Runtime};

pub enum TermMsg {
    Data(Vec<u8>),
    Resize(u32, u32),
    Close,
}

pub const BUF_CAP: usize = 1 << 20;

pub struct OutBuf {
    data: VecDeque<u8>,
    cap: usize,
    seq: u64,
}

impl OutBuf {
    pub fn new(cap: usize) -> Self {
        Self { data: VecDeque::new(), cap, seq: 0 }
    }

    pub fn push(&mut self, chunk: &[u8]) -> u64 {
        self.seq += 1;
        if chunk.len() >= self.cap {
            self.data.clear();
            self.data.extend(&chunk[chunk.len() - self.cap..]);
        } else {
            let over = (self.data.len() + chunk.len()).saturating_sub(self.cap);
            self.data.drain(..over);
            self.data.extend(chunk);
        }
        self.seq
    }

    pub fn seq(&self) -> u64 {
        self.seq
    }

    pub fn snapshot(&self) -> (u64, Vec<u8>) {
        (self.seq, self.data.iter().copied().collect())
    }
}

pub struct TermState {
    buf: OutBuf,
    alive: bool,
    error: Option<String>,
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
            loop {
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
        assert_eq!(b.snapshot(), (2, b"bcde".to_vec()));
    }

    #[test]
    fn oversized_chunk_keeps_tail() {
        let mut b = OutBuf::new(4);
        b.push(b"xy");
        b.push(b"0123456");
        assert_eq!(b.snapshot(), (2, b"3456".to_vec()));
    }

    #[test]
    fn exact_fit_and_empty_snapshot() {
        let mut b = OutBuf::new(3);
        assert_eq!(b.snapshot(), (0, Vec::new()));
        b.push(b"abc");
        assert_eq!(b.snapshot().1, b"abc".to_vec());
        b.push(b"d");
        assert_eq!(b.snapshot().1, b"bcd".to_vec());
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
