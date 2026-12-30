use crate::ssh::ServerCfg;
use crate::term::{self, TermMap, TermMsg};
use std::collections::HashMap;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

fn env(k: &str) -> String {
    std::env::var(k).unwrap_or_else(|_| panic!("{k} is not set"))
}

fn cfg() -> ServerCfg {
    ServerCfg {
        id: "it".into(),
        name: "it".into(),
        host: env("NIMBUS_IT_HOST"),
        port: env("NIMBUS_IT_PORT").parse().unwrap(),
        user: env("NIMBUS_IT_USER"),
        key_path: env("NIMBUS_IT_KEY"),
        auth: "key".into(),
        jump: None,
    }
}

fn app() -> tauri::AppHandle<tauri::test::MockRuntime> {
    tauri::test::mock_app().handle().clone()
}

fn terms() -> TermMap {
    Arc::new(Mutex::new(HashMap::new()))
}

fn top() -> Vec<String> {
    let o = Command::new("docker").args(["top", &env("NIMBUS_IT_CONTAINER")]).output().unwrap();
    String::from_utf8_lossy(&o.stdout).lines().map(String::from).collect()
}

fn sessions() -> usize {
    top().iter().filter(|l| l.contains("sshd: tuser@pts")).count()
}

fn shells() -> usize {
    top().iter().filter(|l| l.trim_end().ends_with("/bin/sh")).count()
}

fn threads() -> usize {
    std::fs::read_dir("/proc/self/task").unwrap().count()
}

fn text(t: &TermMap, id: &str) -> (u64, String, bool, Option<String>) {
    use base64::Engine;
    let a = term::attach(t, id).unwrap();
    let v = serde_json::to_value(&a).unwrap();
    let bytes = base64::engine::general_purpose::STANDARD.decode(v["data"].as_str().unwrap()).unwrap();
    (v["seq"].as_u64().unwrap(), String::from_utf8_lossy(&bytes).replace('\r', ""), v["alive"].as_bool().unwrap(), v["error"].as_str().map(String::from))
}

fn wait(t: &TermMap, id: &str, needle: &str, secs: u64) -> String {
    let end = Instant::now() + Duration::from_secs(secs);
    loop {
        let (_, s, _, _) = text(t, id);
        if s.contains(needle) {
            return s;
        }
        assert!(Instant::now() < end, "timeout waiting for {needle:?} in {id}: {s:?}");
        sleep(Duration::from_millis(100));
    }
}

fn send(t: &TermMap, id: &str, s: &str) {
    t.lock().unwrap().get(id).unwrap().send(TermMsg::Data(s.as_bytes().to_vec()));
}

fn resize(t: &TermMap, id: &str, c: u32, r: u32) {
    t.lock().unwrap().get(id).unwrap().send(TermMsg::Resize(c, r));
}

fn start(t: &TermMap, id: &str, c: u32, r: u32) {
    assert!(term::open(app(), t.clone(), cfg(), id.into(), c, r));
    wait(t, id, "$", 15);
}

#[test]
#[ignore]
fn two_terminals_are_independent() {
    let t = terms();
    let base = threads();
    start(&t, "t1", 80, 24);
    start(&t, "t2", 100, 30);
    assert_eq!(sessions(), 2);
    assert_eq!(shells(), 2);
    assert!(!term::open(app(), t.clone(), cfg(), "t1".into(), 80, 24));
    assert_eq!(sessions(), 2);
    send(&t, "t1", "echo AAA$((1+1)); sleep 2; echo A2done$((2+2))\n");
    send(&t, "t2", "echo BBB$((1+2))\n");
    wait(&t, "t2", "BBB3", 5);
    wait(&t, "t1", "AAA2", 5);
    assert!(!text(&t, "t1").1.contains("BBB3"));
    assert!(!text(&t, "t2").1.contains("AAA2"));
    wait(&t, "t1", "A2done4", 6);
    resize(&t, "t1", 120, 40);
    sleep(Duration::from_millis(500));
    send(&t, "t1", "echo SZ1=$(stty size)\n");
    send(&t, "t2", "echo SZ2=$(stty size)\n");
    wait(&t, "t1", "SZ1=40 120", 5);
    wait(&t, "t2", "SZ2=30 100", 5);
    term::close(&t, "t1");
    sleep(Duration::from_secs(2));
    assert_eq!(sessions(), 1);
    assert_eq!(shells(), 1);
    send(&t, "t2", "echo STILL$((20+1))\n");
    wait(&t, "t2", "STILL21", 5);
    assert!(term::attach(&t, "t1").is_none());
    term::close_all(&t);
    sleep(Duration::from_secs(2));
    assert_eq!(sessions(), 0);
    assert_eq!(shells(), 0);
    sleep(Duration::from_secs(1));
    assert!(threads() <= base + 1, "threads {} vs base {base}", threads());
}

#[test]
#[ignore]
fn attach_during_output_is_lossless_and_keeps_the_session() {
    let t = terms();
    start(&t, "t1", 80, 24);
    send(&t, "t1", "echo P\"\"ID=$$\n");
    let pid = {
        let s = wait(&t, "t1", "PID=", 5);
        let i = s.rfind("PID=").unwrap() + 4;
        s[i..].lines().next().unwrap().trim().to_string()
    };
    send(&t, "t1", "for i in $(seq 1 200); do echo N$i; sleep 0.05; done; echo L\"\"OOPEND\n");
    let mut last = 0;
    let mut attaches = 0;
    for _ in 0..40 {
        let (seq, s, _, _) = text(&t, "t1");
        assert!(seq >= last);
        last = seq;
        attaches += 1;
        assert_eq!(sessions(), 1);
        if s.contains("LOOPEND\n") {
            break;
        }
        sleep(Duration::from_millis(300));
    }
    let (_, s, alive, err) = text(&t, "t1");
    assert!(alive && err.is_none());
    let nums: Vec<u32> = s
        .lines()
        .filter_map(|l| l.strip_prefix('N').and_then(|x| x.trim().parse().ok()))
        .collect();
    assert_eq!(nums, (1..=200).collect::<Vec<u32>>());
    send(&t, "t1", "echo P\"\"ID2=$$\n");
    let s = wait(&t, "t1", "PID2=", 5);
    let i = s.rfind("PID2=").unwrap() + 5;
    assert_eq!(s[i..].lines().next().unwrap().trim(), pid);
    assert_eq!(sessions(), 1);
    println!("attaches={attaches} shell_pid={pid}");
    term::close_all(&t);
}

fn docker(args: &[&str]) {
    Command::new("docker").args(args).status().unwrap();
}

#[test]
#[ignore]
fn killed_sshd_reports_errors_frees_threads_and_reopens() {
    let t = terms();
    let base = threads();
    start(&t, "t1", 80, 24);
    start(&t, "t2", 80, 24);
    let during = threads();
    let c = env("NIMBUS_IT_CONTAINER");
    let t0 = Instant::now();
    docker(&["kill", &c]);
    loop {
        let (_, _, a1, e1) = text(&t, "t1");
        let (_, _, a2, e2) = text(&t, "t2");
        if !a1 && !a2 {
            println!("errors after {:?}: {e1:?} / {e2:?}", t0.elapsed());
            break;
        }
        assert!(t0.elapsed() < Duration::from_secs(60), "terminals still alive after 60s");
        sleep(Duration::from_millis(200));
    }
    sleep(Duration::from_secs(2));
    println!("threads base={base} during={during} after={}", threads());
    assert!(threads() <= base + 1);
    docker(&["start", &c]);
    sleep(Duration::from_secs(3));
    assert!(term::open(app(), t.clone(), cfg(), "t1".into(), 80, 24));
    wait(&t, "t1", "$", 15);
    send(&t, "t1", "echo BACK$((3+4))\n");
    wait(&t, "t1", "BACK7", 5);
    assert_eq!(sessions(), 1);
    term::close_all(&t);
}

#[test]
#[ignore]
fn paused_sshd_observation() {
    let t = terms();
    start(&t, "t1", 80, 24);
    let c = env("NIMBUS_IT_CONTAINER");
    docker(&["pause", &c]);
    send(&t, "t1", "echo AFTERPAUSE$((5+5))\n");
    let t0 = Instant::now();
    let mut died = None;
    while t0.elapsed() < Duration::from_secs(50) {
        let (_, _, a, e) = text(&t, "t1");
        if !a {
            died = Some((t0.elapsed(), e));
            break;
        }
        sleep(Duration::from_secs(1));
    }
    println!("paused: died={died:?}");
    docker(&["unpause", &c]);
    sleep(Duration::from_secs(3));
    let (_, s, a, _) = text(&t, "t1");
    println!("after unpause alive={a} has_output={}", s.contains("AFTERPAUSE10"));
    term::close_all(&t);
}
