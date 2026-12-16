use serde::Serialize;
use std::io::{self, ErrorKind};
use std::time::Duration;

pub const PROMPT_SILENCE: Duration = Duration::from_secs(20);
pub const CLOSE_CAP: Duration = Duration::from_secs(20);
pub const MAX_DETACHED: usize = 3;

#[derive(Clone, Copy, Debug)]
pub struct Wait {
    pub idle: Duration,
    pub total: Duration,
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Exited,
    Timeout,
    Lost,
    NeedsInput,
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Note {
    Timeout,
    Lost,
    WrongSudo,
    NeedsInput,
    PollTimeout,
}

impl Note {
    pub fn code(self) -> &'static str {
        match self {
            Note::Timeout => "timeout",
            Note::Lost => "lost",
            Note::WrongSudo => "wrong_sudo",
            Note::NeedsInput => "needs_input",
            Note::PollTimeout => "poll_timeout",
        }
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ExecOut {
    pub code: Option<i32>,
    pub outcome: Outcome,
    pub note: Option<Note>,
    pub ms: u64,
    pub out: String,
}

impl ExecOut {
    pub fn into_checked(mut self) -> Result<ExecOut, String> {
        if self.outcome == Outcome::Exited {
            return Ok(self);
        }
        if self.outcome == Outcome::Timeout {
            self.note = Some(Note::PollTimeout);
        }
        Err(self.failure_text())
    }

    pub fn failure_text(&self) -> String {
        match self.note {
            Some(n) => format!("NOTE\t{}", n.code()),
            None => self.out.clone(),
        }
    }
}

pub trait ExecChannel {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize>;
    fn read_stderr(&mut self, buf: &mut [u8]) -> io::Result<usize>;
    fn write(&mut self, data: &[u8], budget: Duration) -> io::Result<()>;
    fn wait_close(&mut self, budget: Duration) -> Result<(), String>;
    fn exit_status(&mut self) -> Option<i32>;
    fn exit_signal(&mut self) -> bool;
    fn close(&mut self);
    fn detach(&mut self);
    fn elapsed(&self) -> Duration;
    fn pause(&mut self);
}

fn idle(e: &io::Error) -> bool {
    matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut)
}

fn finish(out: String, outcome: Outcome, code: Option<i32>, note: Option<Note>, ms: u64) -> ExecOut {
    ExecOut { code, outcome, note, ms, out }
}

fn budget_left(wait: Wait, elapsed: Duration) -> Duration {
    wait.total.saturating_sub(elapsed).max(Duration::from_secs(1))
}

fn expired(wait: Wait, now: Duration, last_data: Duration) -> bool {
    now >= wait.total || now.saturating_sub(last_data) >= wait.idle
}

fn closed<C: ExecChannel>(ch: &mut C, out: String, wait: Wait) -> ExecOut {
    let left = budget_left(wait, ch.elapsed()).min(CLOSE_CAP);
    let ok = ch.wait_close(left).is_ok();
    let ms = ch.elapsed().as_millis() as u64;
    if !ok {
        ch.detach();
        return finish(out, Outcome::Timeout, None, Some(Note::Timeout), ms);
    }
    if ch.exit_signal() {
        return finish(out, Outcome::Exited, None, None, ms);
    }
    match ch.exit_status() {
        Some(code) => finish(out, Outcome::Exited, Some(code), None, ms),
        None => finish(out, Outcome::Lost, None, Some(Note::Lost), ms),
    }
}

pub fn run_exec<C: ExecChannel>(ch: &mut C, wait: Wait) -> ExecOut {
    let mut out = Vec::new();
    let mut err = Vec::new();
    let mut out_eof = false;
    let mut err_eof = false;
    let mut buf = [0u8; 16384];
    let mut last_data = ch.elapsed();
    let compose = |out: &[u8], err: &[u8]| {
        let mut s = String::from_utf8_lossy(out).into_owned();
        if !err.is_empty() {
            if !s.is_empty() && !s.ends_with('\n') {
                s.push('\n');
            }
            s.push_str(&String::from_utf8_lossy(err));
        }
        s
    };
    loop {
        let mut progress = false;
        if !out_eof {
            match ch.read(&mut buf) {
                Ok(0) => out_eof = true,
                Ok(n) => {
                    out.extend_from_slice(&buf[..n]);
                    progress = true;
                }
                Err(e) if idle(&e) => {}
                Err(_) => {
                    let ms = ch.elapsed().as_millis() as u64;
                    return finish(compose(&out, &err), Outcome::Lost, None, Some(Note::Lost), ms);
                }
            }
        }
        if !err_eof {
            match ch.read_stderr(&mut buf) {
                Ok(0) => err_eof = true,
                Ok(n) => {
                    err.extend_from_slice(&buf[..n]);
                    progress = true;
                }
                Err(e) if idle(&e) => {}
                Err(_) => {
                    let ms = ch.elapsed().as_millis() as u64;
                    return finish(compose(&out, &err), Outcome::Lost, None, Some(Note::Lost), ms);
                }
            }
        }
        if out_eof && err_eof {
            break;
        }
        let now = ch.elapsed();
        if progress {
            last_data = now;
        }
        if expired(wait, now, last_data) {
            ch.detach();
            return finish(compose(&out, &err), Outcome::Timeout, None, Some(Note::Timeout), now.as_millis() as u64);
        }
        if !progress {
            ch.pause();
        }
    }
    closed(ch, compose(&out, &err), wait)
}

pub fn has_sudo_prompt(out: &str, label: &str) -> bool {
    out.trim_end().ends_with(&format!("{label}:"))
}

pub fn is_password_prompt(tail: &str, label: &str) -> bool {
    let Some(line) = tail.trim_end().lines().last() else {
        return false;
    };
    if !line.ends_with(':') {
        return false;
    }
    let low = line.to_lowercase();
    line.contains(label) || low.contains("password") || low.contains("пароль")
}

pub fn strip_sudo_label(out: &str, label: &str) -> String {
    out.replace(&format!("{label}: "), "").replace(&format!("{label}:"), "")
}

fn clean(out: &str, label: &str, sudo_pw: Option<&str>) -> String {
    let mut s = strip_sudo_label(&out.replace('\r', ""), label);
    if let Some(pw) = sudo_pw.filter(|p| p.len() >= 4) {
        s = s.replace(pw, "********");
    }
    s
}

pub fn run_exec_pty<C: ExecChannel>(ch: &mut C, label: &str, sudo_pw: Option<&str>, wait: Wait) -> ExecOut {
    let mut sent_at: Option<usize> = None;
    let mut out = String::new();
    let mut buf = [0u8; 8192];
    let mut last_data = ch.elapsed();
    loop {
        let now = ch.elapsed();
        if expired(wait, now, last_data) {
            ch.detach();
            return finish(clean(&out, label, sudo_pw), Outcome::Timeout, None, Some(Note::Timeout), now.as_millis() as u64);
        }
        match ch.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                last_data = ch.elapsed();
                out.push_str(&String::from_utf8_lossy(&buf[..n]));
                match sent_at {
                    None => {
                        if has_sudo_prompt(&out, label) {
                            if let Some(pw) = sudo_pw {
                                let mut line = pw.as_bytes().to_vec();
                                line.push(b'\n');
                                if ch.write(&line, budget_left(wait, ch.elapsed())).is_err() {
                                    let ms = ch.elapsed().as_millis() as u64;
                                    return finish(clean(&out, label, sudo_pw), Outcome::Lost, None, Some(Note::Lost), ms);
                                }
                                sent_at = Some(out.len());
                            } else {
                                ch.close();
                                let ms = ch.elapsed().as_millis() as u64;
                                return finish(clean(&out, label, sudo_pw), Outcome::NeedsInput, None, Some(Note::NeedsInput), ms);
                            }
                        }
                    }
                    Some(at) => {
                        if has_sudo_prompt(&out[at..], label) {
                            ch.close();
                            let ms = ch.elapsed().as_millis() as u64;
                            return finish(clean(&out, label, sudo_pw), Outcome::NeedsInput, None, Some(Note::WrongSudo), ms);
                        }
                    }
                }
            }
            Err(e) if idle(&e) => {
                if now.saturating_sub(last_data) >= PROMPT_SILENCE
                    && is_password_prompt(&out[sent_at.unwrap_or(0)..], label)
                {
                    ch.close();
                    return finish(clean(&out, label, sudo_pw), Outcome::NeedsInput, None, Some(Note::NeedsInput), now.as_millis() as u64);
                }
                ch.pause();
            }
            Err(_) => {
                let ms = ch.elapsed().as_millis() as u64;
                return finish(clean(&out, label, sudo_pw), Outcome::Lost, None, Some(Note::Lost), ms);
            }
        }
    }
    closed(ch, clean(&out, label, sudo_pw), wait)
}

pub struct DetachedStore<T> {
    items: Vec<(String, T)>,
    max: usize,
}

impl<T> DetachedStore<T> {
    pub const fn new(max: usize) -> Self {
        DetachedStore { items: Vec::new(), max }
    }

    pub fn push(&mut self, sid: &str, item: T) -> Option<T> {
        let evicted = if self.items.iter().filter(|(id, _)| id == sid).count() >= self.max {
            let i = self.items.iter().position(|(id, _)| id == sid).unwrap();
            Some(self.items.remove(i).1)
        } else {
            None
        };
        self.items.push((sid.to_string(), item));
        evicted
    }

    pub fn take(&mut self, sid: &str) -> Vec<T> {
        let (mine, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut self.items).into_iter().partition(|(id, _)| id == sid);
        self.items = rest;
        mine.into_iter().map(|(_, t)| t).collect()
    }

    pub fn take_prefix(&mut self, prefix: &str) -> Vec<T> {
        let (mine, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut self.items).into_iter().partition(|(id, _)| id.starts_with(prefix));
        self.items = rest;
        mine.into_iter().map(|(_, t)| t).collect()
    }

    pub fn count(&self, sid: &str) -> usize {
        self.items.iter().filter(|(id, _)| id == sid).count()
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Retry {
    Safe,
    Never,
}

pub fn is_logical(e: &str) -> bool {
    let l = e.to_lowercase();
    ["DIR_EXISTS", "CONFLICT", "NEED_DIRECT", "INPLACE_OPEN", "INPLACE_PARTIAL", "DIRECT_PARTIAL", "PUBLISH_FAILED", "CONN_CHANGED", "CANCELLED", "TOO_MANY", "TOO_DEEP"].iter().any(|c| e.starts_with(c))
        || l.contains("no such file")
        || l.contains("no such path")
        || l.contains("not found")
        || l.contains("permission denied")
}

pub fn run_with_retry<S, T>(
    slot: &mut Option<S>,
    alive: impl Fn(&S) -> bool,
    mut connect: impl FnMut() -> Result<S, String>,
    mut f: impl FnMut(&S) -> Result<T, String>,
    retry: Retry,
) -> Result<T, String> {
    if !slot.as_ref().map_or(false, |s| alive(s)) {
        *slot = None;
        *slot = Some(connect()?);
    }
    match f(slot.as_ref().unwrap()) {
        Ok(v) => Ok(v),
        Err(e) => {
            if is_logical(&e) {
                return Err(e);
            }
            *slot = None;
            if retry == Retry::Never {
                return Err(e);
            }
            *slot = Some(connect()?);
            f(slot.as_ref().unwrap())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    #[derive(Clone, Copy)]
    enum Gate {
        None,
        Written(usize),
        ErrDrained,
    }

    enum Kind {
        Data(&'static str),
        Eof,
        Fail(ErrorKind),
    }

    struct Item {
        at: u64,
        gate: Gate,
        kind: Kind,
    }

    fn at(secs: u64, kind: Kind) -> Item {
        Item { at: secs * 1000, gate: Gate::None, kind }
    }

    fn gated(gate: Gate, kind: Kind) -> Item {
        Item { at: 0, gate, kind }
    }

    struct Sim {
        out: VecDeque<Item>,
        err: VecDeque<Item>,
        now_ms: u64,
        writes: Vec<Vec<u8>>,
        close_fails: bool,
        status: Option<i32>,
        closed: bool,
        detached: bool,
        signal: bool,
    }

    impl Sim {
        fn new(out: Vec<Item>, err: Vec<Item>, status: Option<i32>) -> Sim {
            Sim {
                out: out.into(),
                err: err.into(),
                now_ms: 0,
                writes: Vec::new(),
                close_fails: false,
                status,
                closed: false,
                detached: false,
                signal: false,
            }
        }

        fn pop(q: &mut VecDeque<Item>, now: u64, writes: usize, other_empty: bool, buf: &mut [u8]) -> io::Result<usize> {
            let Some(front) = q.front() else {
                return Err(io::Error::from(ErrorKind::WouldBlock));
            };
            let open = front.at <= now
                && match front.gate {
                    Gate::None => true,
                    Gate::Written(n) => writes >= n,
                    Gate::ErrDrained => other_empty,
                };
            if !open {
                return Err(io::Error::from(ErrorKind::WouldBlock));
            }
            match q.pop_front().unwrap().kind {
                Kind::Data(s) => {
                    let n = s.len().min(buf.len());
                    buf[..n].copy_from_slice(&s.as_bytes()[..n]);
                    Ok(n)
                }
                Kind::Eof => Ok(0),
                Kind::Fail(k) => Err(io::Error::from(k)),
            }
        }
    }

    impl ExecChannel for Sim {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let e = self.err.is_empty();
            Sim::pop(&mut self.out, self.now_ms, self.writes.len(), e, buf)
        }
        fn read_stderr(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            Sim::pop(&mut self.err, self.now_ms, self.writes.len(), true, buf)
        }
        fn write(&mut self, data: &[u8], _budget: Duration) -> io::Result<()> {
            self.writes.push(data.to_vec());
            Ok(())
        }
        fn wait_close(&mut self, _budget: Duration) -> Result<(), String> {
            if self.close_fails {
                Err("close".into())
            } else {
                Ok(())
            }
        }
        fn exit_status(&mut self) -> Option<i32> {
            self.status
        }
        fn exit_signal(&mut self) -> bool {
            self.signal
        }
        fn detach(&mut self) {
            self.detached = true;
        }
        fn close(&mut self) {
            self.closed = true;
        }
        fn elapsed(&self) -> Duration {
            Duration::from_millis(self.now_ms)
        }
        fn pause(&mut self) {
            self.now_ms += 100;
        }
    }

    const LONG: Wait = Wait { idle: Duration::from_secs(300), total: Duration::from_secs(3600) };
    const SHORT: Wait = Wait { idle: Duration::from_secs(25), total: Duration::from_secs(25) };
    const LABEL: &str = "nimbus-sudo-0123456789abcdef";

    #[test]
    fn unknown_inplace_state_is_not_logical() {
        assert!(!is_logical("INPLACE_UNKNOWN\tx"));
    }

    #[test]
    fn logical_errors_neither_reset_the_session_nor_retry() {
        for msg in ["DIR_EXISTS", "CONFLICT", "NEED_DIRECT", "INPLACE_PARTIAL\tx", "DIRECT_PARTIAL\tx", "CONN_CHANGED", "CANCELLED", "TOO_MANY", "TOO_DEEP", "[SFTP(2)] no such file", "[SFTP(10)] no such path"] {
            let mut slot = Some(1u8);
            let mut calls = 0;
            let mut connects = 0;
            let r: Result<(), String> = run_with_retry(
                &mut slot,
                |_| true,
                || {
                    connects += 1;
                    Ok(2u8)
                },
                |_| {
                    calls += 1;
                    Err(msg.into())
                },
                Retry::Safe,
            );
            assert!(r.is_err());
            assert_eq!((calls, connects, slot), (1, 0, Some(1)));
        }
    }

    #[test]
    fn exit_zero_and_one() {
        let mut s = Sim::new(vec![at(0, Kind::Data("hi\n")), at(0, Kind::Eof)], vec![at(0, Kind::Eof)], Some(0));
        let r = run_exec(&mut s, LONG);
        assert_eq!((r.outcome, r.code, r.out.as_str()), (Outcome::Exited, Some(0), "hi\n"));
        let mut s = Sim::new(vec![at(0, Kind::Eof)], vec![at(0, Kind::Data("bad")), at(0, Kind::Eof)], Some(1));
        let r = run_exec(&mut s, LONG);
        assert_eq!((r.outcome, r.code, r.out.as_str()), (Outcome::Exited, Some(1), "bad"));
    }

    #[test]
    fn long_silence_then_success() {
        let mut s = Sim::new(
            vec![at(40, Kind::Data("done\n")), at(40, Kind::Eof)],
            vec![at(0, Kind::Eof)],
            Some(0),
        );
        let r = run_exec(&mut s, LONG);
        assert_eq!((r.outcome, r.code, r.out.as_str()), (Outcome::Exited, Some(0), "done\n"));
        assert!(r.ms >= 40_000);
    }

    #[test]
    fn pty_long_silence_then_success() {
        let mut s = Sim::new(
            vec![at(40, Kind::Data("upgraded\n")), at(40, Kind::Eof)],
            vec![],
            Some(0),
        );
        let r = run_exec_pty(&mut s, LABEL, None, LONG);
        assert_eq!((r.outcome, r.code, r.out.as_str()), (Outcome::Exited, Some(0), "upgraded\n"));
        assert!(!s.closed);
    }

    #[test]
    fn disconnect_keeps_partial_output() {
        let mut s = Sim::new(
            vec![at(0, Kind::Data("part1\n")), at(5, Kind::Fail(ErrorKind::ConnectionReset))],
            vec![at(0, Kind::Eof)],
            None,
        );
        let r = run_exec(&mut s, LONG);
        assert_eq!((r.outcome, r.code), (Outcome::Lost, None));
        assert!(r.out.starts_with("part1\n"));
        assert_eq!(r.note, Some(Note::Lost));
    }

    #[test]
    fn pty_disconnect_keeps_partial_output() {
        let mut s = Sim::new(
            vec![at(0, Kind::Data("part\n")), at(2, Kind::Fail(ErrorKind::BrokenPipe))],
            vec![],
            None,
        );
        let r = run_exec_pty(&mut s, LABEL, None, LONG);
        assert_eq!((r.outcome, r.code), (Outcome::Lost, None));
        assert!(r.out.starts_with("part\n"));
    }

    #[test]
    fn wait_close_error_after_eof_is_timeout_and_detaches() {
        let mut s = Sim::new(vec![at(0, Kind::Data("ok\n")), at(0, Kind::Eof)], vec![at(0, Kind::Eof)], Some(0));
        s.close_fails = true;
        let r = run_exec(&mut s, LONG);
        assert_eq!((r.outcome, r.code, r.note), (Outcome::Timeout, None, Some(Note::Timeout)));
        assert!(r.out.starts_with("ok\n"));
        assert!(s.detached && !s.closed);
        let mut s = Sim::new(vec![at(0, Kind::Eof)], vec![], Some(0));
        s.close_fails = true;
        let r = run_exec_pty(&mut s, LABEL, None, LONG);
        assert_eq!(r.outcome, Outcome::Timeout);
        assert!(s.detached && !s.closed);
    }

    #[test]
    fn missing_exit_status_is_not_confirmed() {
        let mut s = Sim::new(vec![at(0, Kind::Eof)], vec![at(0, Kind::Eof)], None);
        let r = run_exec(&mut s, LONG);
        assert_eq!((r.outcome, r.code), (Outcome::Lost, None));
    }

    #[test]
    fn sudo_password_is_sent_and_masked() {
        let prompt: &'static str = Box::leak(format!("{LABEL}: ").into_boxed_str());
        let echoed: &'static str = Box::leak(b"hunter2pw".iter().map(|b| *b as char).collect::<String>().into_boxed_str());
        let mut s = Sim::new(
            vec![
                at(0, Kind::Data(prompt)),
                gated(Gate::Written(1), Kind::Data(echoed)),
                gated(Gate::Written(1), Kind::Data("\nresult\n")),
                gated(Gate::Written(1), Kind::Eof),
            ],
            vec![],
            Some(0),
        );
        let r = run_exec_pty(&mut s, LABEL, Some("hunter2pw"), LONG);
        assert_eq!(s.writes, vec![b"hunter2pw\n".to_vec()]);
        assert_eq!((r.outcome, r.code), (Outcome::Exited, Some(0)));
        assert!(!r.out.contains("hunter2pw"));
        assert!(r.out.contains("result"));
    }

    #[test]
    fn repeated_sudo_prompt_needs_input_and_masks() {
        let prompt: &'static str = Box::leak(format!("{LABEL}: ").into_boxed_str());
        let mut s = Sim::new(
            vec![
                at(0, Kind::Data(prompt)),
                gated(Gate::Written(1), Kind::Data("hunter2pw\nSorry, try again.\n")),
                gated(Gate::Written(1), Kind::Data(prompt)),
            ],
            vec![],
            None,
        );
        let r = run_exec_pty(&mut s, LABEL, Some("hunter2pw"), LONG);
        assert_eq!((r.outcome, r.code), (Outcome::NeedsInput, None));
        assert!(s.closed);
        assert!(!r.out.contains("hunter2pw"));
        assert_eq!(r.note, Some(Note::WrongSudo));
    }

    #[test]
    fn su_prompt_waits_for_input() {
        let mut s = Sim::new(vec![at(0, Kind::Data("Password: "))], vec![], None);
        let r = run_exec_pty(&mut s, LABEL, None, LONG);
        assert_eq!((r.outcome, r.code), (Outcome::NeedsInput, None));
        assert!(s.closed && !s.detached);
        assert!(r.ms >= 20_000 && r.ms < 30_000);
        assert_eq!(r.note, Some(Note::NeedsInput));
    }

    #[test]
    fn sudo_prompt_without_cached_password_needs_input() {
        let prompt: &'static str = Box::leak(format!("{LABEL}: ").into_boxed_str());
        let mut s = Sim::new(vec![at(0, Kind::Data(prompt))], vec![], None);
        let r = run_exec_pty(&mut s, LABEL, None, LONG);
        assert_eq!(r.outcome, Outcome::NeedsInput);
        assert_eq!(r.note, Some(Note::NeedsInput));
        assert!(s.closed && !s.detached);
        assert!(r.ms < 1_000);
        assert!(s.writes.is_empty());
    }

    #[test]
    fn idle_timeout_detaches_without_closing() {
        let mut s = Sim::new(vec![at(0, Kind::Data("started\n"))], vec![], None);
        let r = run_exec(&mut s, LONG);
        assert_eq!((r.outcome, r.code, r.note), (Outcome::Timeout, None, Some(Note::Timeout)));
        assert_eq!(r.out, "started\n");
        assert!(r.ms >= 300_000 && r.ms < 301_000);
        assert!(s.detached);
        assert!(!s.closed);
        let mut s = Sim::new(vec![at(0, Kind::Data("started\n"))], vec![], None);
        let r = run_exec_pty(&mut s, LABEL, None, LONG);
        assert_eq!(r.outcome, Outcome::Timeout);
        assert!(s.detached && !s.closed);
    }

    #[test]
    fn continuous_output_is_not_cut_by_idle_limit() {
        let mut items = Vec::new();
        for i in 0..40u64 {
            items.push(at(i * 15, Kind::Data("x")));
        }
        items.push(at(600, Kind::Eof));
        let mut s = Sim::new(items, vec![at(0, Kind::Eof)], Some(0));
        let r = run_exec(&mut s, LONG);
        assert_eq!((r.outcome, r.code), (Outcome::Exited, Some(0)));
        assert_eq!(r.out.len(), 40);
    }

    #[test]
    fn hard_ceiling_stops_endless_output() {
        let mut items = Vec::new();
        for i in 0..400u64 {
            items.push(at(i * 15, Kind::Data("x")));
        }
        let mut s = Sim::new(items, vec![], None);
        let wait = Wait { idle: Duration::from_secs(300), total: Duration::from_secs(3600) };
        let r = run_exec(&mut s, wait);
        assert_eq!(r.outcome, Outcome::Timeout);
        assert!(r.ms >= 3_600_000 && r.ms < 3_601_000);
        assert!(s.detached && !s.closed);
    }

    #[test]
    fn exit_signal_is_confirmed_without_code() {
        let mut s = Sim::new(vec![at(0, Kind::Eof)], vec![at(0, Kind::Eof)], Some(0));
        s.signal = true;
        let r = run_exec(&mut s, LONG);
        assert_eq!((r.outcome, r.code), (Outcome::Exited, None));
    }

    #[test]
    fn su_prompt_before_silence_limit_keeps_waiting() {
        let mut s = Sim::new(vec![at(0, Kind::Data("Password: ")), at(10, Kind::Data("ok\n")), at(10, Kind::Eof)], vec![], Some(0));
        let r = run_exec_pty(&mut s, LABEL, None, LONG);
        assert_eq!((r.outcome, r.code), (Outcome::Exited, Some(0)));
    }

    #[test]
    fn large_stderr_with_empty_stdout() {
        let mut err = Vec::new();
        for _ in 0..50 {
            err.push(at(0, Kind::Data("0123456789abcdef0123456789abcdef\n")));
        }
        err.push(at(0, Kind::Eof));
        let mut s = Sim::new(vec![gated(Gate::ErrDrained, Kind::Eof)], err, Some(2));
        let r = run_exec(&mut s, SHORT);
        assert_eq!((r.outcome, r.code), (Outcome::Exited, Some(2)));
        assert_eq!(r.out.len(), 50 * 33);
    }

    #[test]
    fn never_retry_sends_once_on_lost() {
        let mut sends = 0;
        let mut connects = 0;
        let mut slot: Option<u8> = None;
        let r = run_with_retry(
            &mut slot,
            |_| true,
            || {
                connects += 1;
                Ok(1u8)
            },
            |_| {
                sends += 1;
                let mut s = Sim::new(vec![at(0, Kind::Fail(ErrorKind::ConnectionReset))], vec![], None);
                Ok(run_exec(&mut s, LONG))
            },
            Retry::Never,
        );
        assert_eq!(r.unwrap().outcome, Outcome::Lost);
        assert_eq!((sends, connects), (1, 1));
    }

    #[test]
    fn never_retry_does_not_resend_on_error() {
        let mut sends = 0;
        let mut slot: Option<u8> = None;
        let r: Result<(), String> = run_with_retry(&mut slot, |_| true, || Ok(1u8), |_| {
            sends += 1;
            Err("x".into())
        }, Retry::Never);
        assert!(r.is_err());
        assert_eq!(sends, 1);
        assert!(slot.is_none());
    }

    #[test]
    fn safe_retry_resends_once() {
        let mut sends = 0;
        let mut slot: Option<u8> = None;
        let r: Result<(), String> = run_with_retry(&mut slot, |_| true, || Ok(1u8), |_| {
            sends += 1;
            Err("x".into())
        }, Retry::Safe);
        assert!(r.is_err());
        assert_eq!(sends, 2);
    }

    #[test]
    fn connect_failure_sends_nothing() {
        let mut sends = 0;
        let mut slot: Option<u8> = None;
        let r: Result<(), String> = run_with_retry(&mut slot, |_| true, || Err("no route".into()), |_| {
            sends += 1;
            Ok(())
        }, Retry::Never);
        assert!(r.is_err());
        assert_eq!(sends, 0);
    }

    #[test]
    fn detached_store_caps_per_server_and_evicts_oldest() {
        let mut st: DetachedStore<u32> = DetachedStore::new(MAX_DETACHED);
        assert_eq!(st.push("a", 1), None);
        assert_eq!(st.push("a", 2), None);
        assert_eq!(st.push("a", 3), None);
        assert_eq!(st.push("b", 9), None);
        assert_eq!(st.push("a", 4), Some(1));
        assert_eq!(st.count("a"), 3);
        assert_eq!(st.count("b"), 1);
        assert_eq!(st.take("a"), vec![2, 3, 4]);
        assert_eq!(st.count("a"), 0);
        assert_eq!(st.take("b"), vec![9]);
        st.push("s1\u{1}k1", 5);
        st.push("s1\u{1}k2", 6);
        st.push("s2\u{1}k", 7);
        assert_eq!(st.take_prefix("s1\u{1}"), vec![5, 6]);
        assert_eq!(st.count("s2\u{1}k"), 1);
    }

    #[test]
    fn checked_timeout_has_its_own_code() {
        let mut s = Sim::new(vec![], vec![], None);
        let r = run_exec(&mut s, SHORT).into_checked();
        assert_eq!(r.unwrap_err(), "NOTE\tpoll_timeout");
        let mut s = Sim::new(vec![at(0, Kind::Eof)], vec![at(0, Kind::Eof)], Some(0));
        assert!(run_exec(&mut s, SHORT).into_checked().is_ok());
        let mut s = Sim::new(vec![at(0, Kind::Fail(ErrorKind::ConnectionReset))], vec![], None);
        assert_eq!(run_exec(&mut s, SHORT).into_checked().unwrap_err(), "NOTE\tlost");
    }

    #[test]
    fn failure_text_is_a_code() {
        let o = ExecOut { code: None, outcome: Outcome::Timeout, note: Some(Note::Timeout), ms: 1, out: "x".into() };
        assert_eq!(o.failure_text(), "NOTE\ttimeout");
    }

    #[test]
    fn serialized_shape() {
        let o = ExecOut { code: None, outcome: Outcome::NeedsInput, note: Some(Note::NeedsInput), ms: 1, out: String::new() };
        assert_eq!(
            serde_json::to_string(&o).unwrap(),
            r#"{"code":null,"outcome":"needs_input","note":"needs_input","ms":1,"out":""}"#
        );
    }

    #[test]
    fn sudo_prompt_requires_label() {
        let label = "nimbus-sudo-0123456789abcdef";
        assert!(!has_sudo_prompt("[sudo] password for root: ", label));
        assert!(!has_sudo_prompt("Password: ", label));
        assert!(has_sudo_prompt(&format!("{label}: "), label));
        assert!(has_sudo_prompt(&format!("out\n{label}: "), label));
        assert!(!has_sudo_prompt(&format!("SUDO_PROMPT={label}: \nHOME=/root\n"), label));
        assert!(!has_sudo_prompt(&format!("{label}: \nok\n"), label));
    }

    #[test]
    fn password_prompt_detection() {
        let label = "nimbus-sudo-0123456789abcdef";
        assert!(is_password_prompt(&format!("x\n{label}: "), label));
        assert!(is_password_prompt("Password: ", label));
        assert!(is_password_prompt("[sudo] password for me:", label));
        assert!(is_password_prompt("Пароль: ", label));
        assert!(!is_password_prompt("done\n", label));
        assert!(!is_password_prompt("password: ok\n", label));
        assert!(!is_password_prompt("Continue? [Y/n]", label));
        assert!(!is_password_prompt("password reset done\n", label));
        assert!(!is_password_prompt("", label));
    }

    #[test]
    fn sudo_label_is_stripped() {
        let label = "nimbus-sudo-0123456789abcdef";
        let out = format!("{label}: \nhello\n");
        assert_eq!(strip_sudo_label(&out, label), "\nhello\n");
    }

}
