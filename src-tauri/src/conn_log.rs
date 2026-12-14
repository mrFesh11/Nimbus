use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};

pub const ROTATE_AT: u64 = 512 * 1024;

pub static PATH: OnceLock<PathBuf> = OnceLock::new();
static ENABLED: AtomicBool = AtomicBool::new(true);
static LOCK: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Stage {
    Resolve,
    Tcp,
    Handshake,
    HostKey,
    Jump,
    Auth,
    Test,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Class {
    Ok,
    Timeout,
    Refused,
    Dns,
    Auth,
    HostKey,
    Protocol,
    Other,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
pub struct Record {
    pub ts: u64,
    pub stage: Stage,
    pub class: Class,
    pub server: String,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct Info {
    pub bytes: u64,
    pub files: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportData {
    pub version: &'static str,
    pub os: &'static str,
    pub now: u64,
    pub records: Vec<Record>,
}

pub fn classify(err: &str) -> Class {
    let e = err.to_lowercase();
    if e.contains("timed out") || e.contains("timeout") {
        Class::Timeout
    } else if e.contains("refused") {
        Class::Refused
    } else if e.contains("resolve") || e.contains("name or service") || e.contains("dns") {
        Class::Dns
    } else if e.contains("hostkey") {
        Class::HostKey
    } else if e.contains("auth") || e.contains("permission denied") {
        Class::Auth
    } else if e.contains("handshake") || e.contains("kex") || e.contains("protocol") {
        Class::Protocol
    } else {
        Class::Other
    }
}

fn clean_id(id: &str) -> String {
    if !id.is_empty() && id.len() <= 40 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        id.to_string()
    } else {
        "?".to_string()
    }
}

fn rotated(path: &Path) -> PathBuf {
    path.with_extension("log.1")
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn append(path: &Path, limit: u64, rec: &Record) {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if std::fs::metadata(path).map(|m| m.len() > limit).unwrap_or(false) {
        let _ = std::fs::rename(path, rotated(path));
    }
    let Ok(line) = serde_json::to_string(rec) else { return };
    let mut opts = std::fs::OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
    if let Ok(mut f) = opts.open(path) {
        let _ = writeln!(f, "{line}");
    }
}

fn write_event(path: Option<&Path>, on: bool, stage: Stage, class: Class, server: &str) {
    if !on {
        return;
    }
    let Some(path) = path else { return };
    append(
        path,
        ROTATE_AT,
        &Record { ts: now_ms(), stage, class, server: clean_id(server) },
    );
}

pub fn event(stage: Stage, class: Class, server: &str) {
    write_event(PATH.get().map(|p| p.as_path()), ENABLED.load(Ordering::Relaxed), stage, class, server);
}

pub fn event_err(stage: Stage, err: &str, server: &str) {
    event(stage, classify(err), server);
}

pub fn set_enabled(on: bool) {
    ENABLED.store(on, Ordering::Relaxed);
}

pub fn info(path: &Path) -> Info {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut out = Info { bytes: 0, files: 0 };
    for p in [path.to_path_buf(), rotated(path)] {
        if let Ok(m) = std::fs::metadata(&p) {
            out.bytes += m.len();
            out.files += 1;
        }
    }
    out
}

pub fn clear(path: &Path) -> Result<(), String> {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut first: Option<String> = None;
    for p in [path.to_path_buf(), rotated(path)] {
        match std::fs::remove_file(&p) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                first.get_or_insert(e.to_string());
            }
        }
    }
    match first {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

pub fn records(path: &Path) -> Vec<Record> {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut out = Vec::new();
    for p in [rotated(path), path.to_path_buf()] {
        let Ok(text) = std::fs::read_to_string(&p) else { continue };
        out.extend(text.lines().filter_map(|l| serde_json::from_str::<Record>(l).ok()));
    }
    out
}

pub fn export(path: &Path) -> ExportData {
    ExportData {
        version: env!("CARGO_PKG_VERSION"),
        os: std::env::consts::OS,
        now: now_ms(),
        records: records(path)
            .into_iter()
            .map(|r| Record { server: clean_id(&r.server), ..r })
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("nimbus-connlog-{}-{}", name, std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn rec(n: u64) -> Record {
        Record { ts: n, stage: Stage::Tcp, class: Class::Ok, server: "s1".into() }
    }

    #[test]
    fn disabled_flag_blocks_event_writes() {
        let dir = tmp("off");
        let path = dir.join("connection.log");
        write_event(Some(&path), false, Stage::Tcp, Class::Ok, "s1");
        assert!(!path.exists());
        write_event(Some(&path), true, Stage::Tcp, Class::Ok, "s1");
        assert_eq!(records(&path).len(), 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn append_rotates_and_info_counts_both_files() {
        let dir = tmp("rot");
        let path = dir.join("connection.log");
        assert_eq!(info(&path), Info { bytes: 0, files: 0 });
        for i in 0..30 {
            append(&path, 200, &rec(i));
        }
        let i = info(&path);
        assert_eq!(i.files, 2);
        assert!(i.bytes > 0);
        assert!(rotated(&path).exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn info_with_one_missing_file() {
        let dir = tmp("one");
        let path = dir.join("connection.log");
        append(&path, ROTATE_AT, &rec(1));
        assert_eq!(info(&path).files, 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn clear_removes_both_files_and_tolerates_missing() {
        let dir = tmp("clear");
        let path = dir.join("connection.log");
        clear(&path).unwrap();
        for i in 0..30 {
            append(&path, 200, &rec(i));
        }
        clear(&path).unwrap();
        assert!(!path.exists());
        assert!(!rotated(&path).exists());
        assert_eq!(info(&path).files, 0);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn clear_reports_an_error_it_cannot_remove() {
        let dir = tmp("deny");
        let path = dir.join("connection.log");
        std::fs::create_dir_all(path.join("inner")).unwrap();
        append(&rotated(&path), ROTATE_AT, &rec(1));
        assert!(clear(&path).is_err());
        assert!(!rotated(&path).exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn export_keeps_only_allowed_fields() {
        let dir = tmp("exp");
        let path = dir.join("connection.log");
        let markers = [
            "192.0.2.77",
            "2001:db8::dead:beef",
            "https://example.invalid/path?token=SECRETTOKEN",
            "login-marker-user",
            "SECRETPASS9",
        ];
        let mut text = String::new();
        for m in markers {
            text.push_str(&format!("1700000000000 {m}:22 handshake error: {m}\n"));
        }
        text.push_str(&format!(
            "{{\"ts\":5,\"stage\":\"tcp\",\"class\":\"timeout\",\"server\":\"s1\",\"host\":\"{}\",\"err\":\"{}\"}}\n",
            markers[0], markers[3]
        ));
        text.push_str(&format!(
            "{{\"ts\":6,\"stage\":\"{}\",\"class\":\"ok\",\"server\":\"s1\"}}\n",
            markers[2]
        ));
        text.push_str(&format!(
            "{{\"ts\":7,\"stage\":\"auth\",\"class\":\"auth\",\"server\":\"{}\"}}\n",
            markers[1]
        ));
        std::fs::write(&path, text).unwrap();
        let data = export(&path);
        let out = serde_json::to_string(&data).unwrap();
        for m in markers {
            assert!(!out.contains(m), "leaked {m}");
        }
        assert_eq!(data.records.len(), 2);
        assert_eq!(data.records[0].server, "s1");
        assert_eq!(data.records[1].server, "?");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn jump_stage_serializes_separately() {
        assert_eq!(serde_json::to_string(&Stage::Jump).unwrap(), "\"jump\"");
        assert_eq!(serde_json::to_string(&Stage::HostKey).unwrap(), "\"host_key\"");
    }

    #[test]
    fn classify_maps_errors_without_keeping_text() {
        assert_eq!(classify("connect 192.0.2.1:22: connection timed out"), Class::Timeout);
        assert_eq!(classify("Connection refused (os error 111)"), Class::Refused);
        assert_eq!(classify("resolve host.example: failure"), Class::Dns);
        assert_eq!(classify("auth failed"), Class::Auth);
        assert_eq!(classify("whatever"), Class::Other);
    }

    #[test]
    fn server_id_is_sanitized() {
        assert_eq!(clean_id("s1abc"), "s1abc");
        assert_eq!(clean_id("192.0.2.1"), "?");
        assert_eq!(clean_id("user@host"), "?");
        assert_eq!(clean_id(""), "?");
    }
}
