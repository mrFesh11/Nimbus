use std::time::{Duration, Instant};

pub const ACK_WAIT: Duration = Duration::from_secs(5);
pub const REPEAT_QUIT: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Req {
    Close,
    Quit,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Begin {
    Ask(u64),
    ForceExit,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Fallback {
    Hide,
    Exit,
}

struct Pending {
    id: u64,
    req: Req,
    acked: bool,
}

pub struct Tracker {
    next: u64,
    pending: Option<Pending>,
    quit_since: Option<Instant>,
}

impl Tracker {
    pub const fn new() -> Self {
        Tracker { next: 1, pending: None, quit_since: None }
    }

    pub fn begin(&mut self, req: Req, now: Instant) -> Begin {
        if req == Req::Quit {
            if self.quit_since.is_some_and(|t| now.saturating_duration_since(t) < REPEAT_QUIT) {
                return Begin::ForceExit;
            }
            self.quit_since = Some(now);
        }
        let id = self.next;
        self.next += 1;
        self.pending = Some(Pending { id, req, acked: false });
        Begin::Ask(id)
    }

    pub fn ack(&mut self, id: u64) -> bool {
        match self.pending.as_mut() {
            Some(p) if p.id == id => {
                p.acked = true;
                true
            }
            _ => false,
        }
    }

    pub fn expire(&mut self, id: u64) -> Option<Fallback> {
        match &self.pending {
            Some(p) if p.id == id && !p.acked => {
                let fb = if p.req == Req::Quit { Fallback::Exit } else { Fallback::Hide };
                self.pending = None;
                self.quit_since = None;
                Some(fb)
            }
            _ => None,
        }
    }

    pub fn done(&mut self) {
        self.pending = None;
        self.quit_since = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(ms: u64, base: Instant) -> Instant {
        base + Duration::from_millis(ms)
    }

    #[test]
    fn unanswered_close_falls_back_to_hide_and_quit_to_exit() {
        let t0 = Instant::now();
        let mut t = Tracker::new();
        let Begin::Ask(a) = t.begin(Req::Close, t0) else { panic!() };
        assert_eq!(t.expire(a), Some(Fallback::Hide));
        let Begin::Ask(b) = t.begin(Req::Quit, at(100, t0)) else { panic!() };
        assert_eq!(t.expire(b), Some(Fallback::Exit));
        assert_eq!(t.expire(b), None);
    }

    #[test]
    fn an_acknowledged_request_is_never_forced_by_the_timer() {
        let t0 = Instant::now();
        let mut t = Tracker::new();
        let Begin::Ask(a) = t.begin(Req::Quit, t0) else { panic!() };
        assert!(t.ack(a));
        assert_eq!(t.expire(a), None);
        assert!(!t.ack(a + 1));
    }

    #[test]
    fn a_stale_id_does_not_touch_a_newer_request() {
        let t0 = Instant::now();
        let mut t = Tracker::new();
        let Begin::Ask(a) = t.begin(Req::Close, t0) else { panic!() };
        let Begin::Ask(b) = t.begin(Req::Close, at(50, t0)) else { panic!() };
        assert_ne!(a, b);
        assert_eq!(t.expire(a), None);
        assert!(!t.ack(a));
        assert_eq!(t.expire(b), Some(Fallback::Hide));
    }

    #[test]
    fn a_second_quit_within_ten_seconds_forces_the_exit() {
        let t0 = Instant::now();
        let mut t = Tracker::new();
        let Begin::Ask(a) = t.begin(Req::Quit, t0) else { panic!() };
        assert!(t.ack(a));
        assert_eq!(t.begin(Req::Quit, at(9_000, t0)), Begin::ForceExit);
        assert!(matches!(t.begin(Req::Quit, at(10_000, t0)), Begin::Ask(_)));
    }

    #[test]
    fn a_finished_or_cancelled_quit_does_not_count_as_a_repeat() {
        let t0 = Instant::now();
        let mut t = Tracker::new();
        assert!(matches!(t.begin(Req::Quit, t0), Begin::Ask(_)));
        t.done();
        assert!(matches!(t.begin(Req::Quit, at(1_000, t0)), Begin::Ask(_)));
    }

    #[test]
    fn the_ui_gets_five_seconds_to_acknowledge() {
        assert_eq!(ACK_WAIT, Duration::from_secs(5));
        assert!(ACK_WAIT < REPEAT_QUIT);
    }

    #[test]
    fn a_busy_refusal_keeps_the_quit_window_so_a_repeat_forces_the_exit() {
        let t0 = Instant::now();
        let mut t = Tracker::new();
        let Begin::Ask(a) = t.begin(Req::Quit, t0) else { panic!() };
        assert!(t.ack(a));
        assert_eq!(t.expire(a), None);
        assert_eq!(t.begin(Req::Quit, at(4_000, t0)), Begin::ForceExit);
    }

    #[test]
    fn closing_the_window_never_counts_as_a_quit() {
        let t0 = Instant::now();
        let mut t = Tracker::new();
        assert!(matches!(t.begin(Req::Close, t0), Begin::Ask(_)));
        assert!(matches!(t.begin(Req::Close, at(10, t0)), Begin::Ask(_)));
        assert!(matches!(t.begin(Req::Quit, at(20, t0)), Begin::Ask(_)));
    }
}
