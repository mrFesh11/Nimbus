use serde::Serialize;
use std::io::{self, ErrorKind};
use std::time::Duration;

pub const PROMPT_SILENCE: Duration = Duration::from_secs(3);
pub const NOTE_TIMEOUT: &str = "Nimbus перестал ждать; команда на сервере может продолжать работу";
pub const NOTE_LOST: &str = "соединение прервано — результат команды неизвестен";
pub const NOTE_WRONG_SUDO: &str = "sudo снова запросил пароль — вероятно, неверный пароль";
pub const NOTE_NEEDS_INPUT: &str = "команда ждала ввода пароля (su/doas/sudo -p не поддерживаются)";

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Exited,
    Timeout,
    Lost,
    NeedsInput,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ExecOut {
    pub code: Option<i32>,
    pub outcome: Outcome,
    pub ms: u64,
    pub out: String,
}

pub trait ExecChannel {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize>;
    fn read_stderr(&mut self, buf: &mut [u8]) -> io::Result<usize>;
    fn write(&mut self, data: &[u8]) -> io::Result<()>;
    fn wait_close(&mut self) -> Result<(), String>;
    fn exit_status(&mut self) -> Option<i32>;
    fn close(&mut self);
    fn elapsed(&self) -> Duration;
    fn pause(&mut self);
}

fn idle(e: &io::Error) -> bool {
    matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut)
}

fn finish(out: String, outcome: Outcome, code: Option<i32>, note: Option<&str>, ms: u64) -> ExecOut {
    let mut out = out;
    if let Some(n) = note {
        if !out.is_empty() && !out.ends_with('\n') {
            out.push('\n');
        }
        out.push_str(n);
    }
    ExecOut { code, outcome, ms, out }
}

fn closed<C: ExecChannel>(ch: &mut C, out: String, ms: u64) -> ExecOut {
    if ch.wait_close().is_err() {
        return finish(out, Outcome::Lost, None, Some(NOTE_LOST), ms);
    }
    match ch.exit_status() {
        Some(code) => finish(out, Outcome::Exited, Some(code), None, ms),
        None => finish(out, Outcome::Lost, None, Some(NOTE_LOST), ms),
    }
}

pub fn run_exec<C: ExecChannel>(ch: &mut C, max_wait: Duration) -> ExecOut {
    let mut out = Vec::new();
    let mut err = Vec::new();
    let mut out_eof = false;
    let mut err_eof = false;
    let mut buf = [0u8; 16384];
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
                    return finish(compose(&out, &err), Outcome::Lost, None, Some(NOTE_LOST), ms);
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
                    return finish(compose(&out, &err), Outcome::Lost, None, Some(NOTE_LOST), ms);
                }
            }
        }
        if out_eof && err_eof {
            break;
        }
        let elapsed = ch.elapsed();
        if elapsed >= max_wait {
            return finish(compose(&out, &err), Outcome::Timeout, None, Some(NOTE_TIMEOUT), elapsed.as_millis() as u64);
        }
        if !progress {
            ch.pause();
        }
    }
    let ms = ch.elapsed().as_millis() as u64;
    closed(ch, compose(&out, &err), ms)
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

pub fn run_exec_pty<C: ExecChannel>(
    ch: &mut C,
    label: &str,
    sudo_pw: Option<&str>,
    max_wait: Duration,
) -> ExecOut {
    let mut sent_at: Option<usize> = None;
    let mut out = String::new();
    let mut buf = [0u8; 8192];
    let mut last_data = ch.elapsed();
    loop {
        let now = ch.elapsed();
        if now >= max_wait {
            return finish(clean(&out, label, sudo_pw), Outcome::Timeout, None, Some(NOTE_TIMEOUT), now.as_millis() as u64);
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
                                if ch.write(&line).is_err() {
                                    let ms = ch.elapsed().as_millis() as u64;
                                    return finish(clean(&out, label, sudo_pw), Outcome::Lost, None, Some(NOTE_LOST), ms);
                                }
                                sent_at = Some(out.len());
                            }
                        }
                    }
                    Some(at) => {
                        if has_sudo_prompt(&out[at..], label) {
                            ch.close();
                            let ms = ch.elapsed().as_millis() as u64;
                            return finish(clean(&out, label, sudo_pw), Outcome::NeedsInput, None, Some(NOTE_WRONG_SUDO), ms);
                        }
                    }
                }
            }
            Err(e) if idle(&e) => {
                if now.saturating_sub(last_data) >= PROMPT_SILENCE
                    && is_password_prompt(&out[sent_at.unwrap_or(0)..], label)
                {
                    ch.close();
                    return finish(clean(&out, label, sudo_pw), Outcome::NeedsInput, None, Some(NOTE_NEEDS_INPUT), now.as_millis() as u64);
                }
                ch.pause();
            }
            Err(_) => {
                let ms = ch.elapsed().as_millis() as u64;
                return finish(clean(&out, label, sudo_pw), Outcome::Lost, None, Some(NOTE_LOST), ms);
            }
        }
    }
    let ms = ch.elapsed().as_millis() as u64;
    closed(ch, clean(&out, label, sudo_pw), ms)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Retry {
    Safe,
    Never,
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
        fn write(&mut self, data: &[u8]) -> io::Result<()> {
            self.writes.push(data.to_vec());
            Ok(())
        }
        fn wait_close(&mut self) -> Result<(), String> {
            if self.close_fails {
                Err("close".into())
            } else {
                Ok(())
            }
        }
        fn exit_status(&mut self) -> Option<i32> {
            self.status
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

    const LONG: Duration = Duration::from_secs(300);
    const LABEL: &str = "nimbus-sudo-0123456789abcdef";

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
        assert!(r.out.contains(NOTE_LOST));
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
    fn wait_close_error_is_lost_not_exit_minus_one() {
        let mut s = Sim::new(vec![at(0, Kind::Data("ok\n")), at(0, Kind::Eof)], vec![at(0, Kind::Eof)], Some(0));
        s.close_fails = true;
        let r = run_exec(&mut s, LONG);
        assert_eq!((r.outcome, r.code), (Outcome::Lost, None));
        assert!(r.out.starts_with("ok\n"));
        let mut s = Sim::new(vec![at(0, Kind::Eof)], vec![], Some(0));
        s.close_fails = true;
        assert_eq!(run_exec_pty(&mut s, LABEL, None, LONG).outcome, Outcome::Lost);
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
        assert!(r.out.contains(NOTE_WRONG_SUDO));
    }

    #[test]
    fn su_prompt_waits_for_input() {
        let mut s = Sim::new(vec![at(0, Kind::Data("Password: "))], vec![], None);
        let r = run_exec_pty(&mut s, LABEL, None, LONG);
        assert_eq!((r.outcome, r.code), (Outcome::NeedsInput, None));
        assert!(s.closed);
        assert!(r.ms < 10_000);
    }

    #[test]
    fn sudo_prompt_without_cached_password_needs_input() {
        let prompt: &'static str = Box::leak(format!("{LABEL}: ").into_boxed_str());
        let mut s = Sim::new(vec![at(0, Kind::Data(prompt))], vec![], None);
        let r = run_exec_pty(&mut s, LABEL, None, LONG);
        assert_eq!(r.outcome, Outcome::NeedsInput);
        assert!(s.writes.is_empty());
    }

    #[test]
    fn total_timeout_reports_unknown_and_keeps_output() {
        let mut s = Sim::new(vec![at(0, Kind::Data("started\n"))], vec![], None);
        let r = run_exec(&mut s, Duration::from_secs(300));
        assert_eq!((r.outcome, r.code), (Outcome::Timeout, None));
        assert!(r.out.starts_with("started\n"));
        assert!(r.out.contains(NOTE_TIMEOUT));
        assert!(r.ms >= 300_000 && r.ms < 301_000);
        let mut s = Sim::new(vec![at(0, Kind::Data("started\n"))], vec![], None);
        let r = run_exec_pty(&mut s, LABEL, None, Duration::from_secs(300));
        assert_eq!(r.outcome, Outcome::Timeout);
    }

    #[test]
    fn slow_drip_hits_limit() {
        let mut items = Vec::new();
        for i in 0..40u64 {
            items.push(at(i * 15, Kind::Data("x")));
        }
        let mut s = Sim::new(items, vec![], None);
        let r = run_exec(&mut s, Duration::from_secs(300));
        assert_eq!(r.outcome, Outcome::Timeout);
        assert!(r.ms < 302_000);
    }

    #[test]
    fn large_stderr_with_empty_stdout() {
        let mut err = Vec::new();
        for _ in 0..50 {
            err.push(at(0, Kind::Data("0123456789abcdef0123456789abcdef\n")));
        }
        err.push(at(0, Kind::Eof));
        let mut s = Sim::new(vec![gated(Gate::ErrDrained, Kind::Eof)], err, Some(2));
        let r = run_exec(&mut s, Duration::from_secs(25));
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
    fn serialized_shape() {
        let o = ExecOut { code: None, outcome: Outcome::NeedsInput, ms: 1, out: String::new() };
        assert_eq!(
            serde_json::to_string(&o).unwrap(),
            r#"{"code":null,"outcome":"needs_input","ms":1,"out":""}"#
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
