use crate::atomic::{self, Opts, WriteMode, Written};
use crate::DirResult;
use serde::{Deserialize, Serialize};
use std::cell::Cell;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

pub const ERR_PATH: &str = "PATH_INVALID";
pub const ERR_INSIDE: &str = "INSIDE_SELF";
pub const ERR_EXDEV: &str = "EXDEV";
pub const ERR_NOT_FOUND: &str = "NOT_FOUND";
pub const ERR_TOO_MANY: &str = "TOO_MANY";
pub const ERR_TOO_DEEP: &str = "TOO_DEEP";
pub const ERR_CANCELLED: &str = "CANCELLED";
pub const ERR_BUSY: &str = "OP_BUSY";
pub const MAX_DEPTH: usize = 256;
pub const MAX_OBJECTS: usize = 200_000;
pub const ERR_SAME: &str = "SAME_FILE";
pub const ERR_UTF8: &str = "NAME_NOT_UTF8";
const NAME_MAX: usize = 255;
const TEXT_MAX: u64 = 4 * 1024 * 1024;

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Node {
    Dir,
    File,
    Link,
    Other,
}

#[derive(Clone, Debug)]
pub struct Meta {
    pub node: Node,
    pub size: u64,
    pub mtime: u64,
    pub mtime_ns: u32,
    pub mode: u32,
    pub uid: Option<u32>,
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub enum Fail {
    Denied(String),
    Missing(String),
    Transport(String),
    Other(String),
}

impl Fail {
    pub fn msg(&self) -> &str {
        match self {
            Fail::Denied(m) | Fail::Missing(m) | Fail::Transport(m) | Fail::Other(m) => m,
        }
    }

    fn code(&self) -> &'static str {
        match self {
            Fail::Denied(_) => "DENIED",
            Fail::Missing(_) => ERR_NOT_FOUND,
            Fail::Transport(_) => "UNKNOWN",
            Fail::Other(m) if m == ERR_UTF8 => ERR_UTF8,
            Fail::Other(m) if m == "CHANGED" => "CHANGED",
            Fail::Other(_) => "FAILED",
        }
    }
}

impl From<std::io::Error> for Fail {
    fn from(e: std::io::Error) -> Self {
        match e.kind() {
            std::io::ErrorKind::NotFound => Fail::Missing(e.to_string()),
            std::io::ErrorKind::PermissionDenied => Fail::Denied(e.to_string()),
            _ => Fail::Other(e.to_string()),
        }
    }
}

impl From<ssh2::Error> for Fail {
    fn from(e: ssh2::Error) -> Self {
        match e.code() {
            ssh2::ErrorCode::SFTP(2) => Fail::Missing(e.to_string()),
            ssh2::ErrorCode::SFTP(3) => Fail::Denied(e.to_string()),
            ssh2::ErrorCode::SFTP(6) | ssh2::ErrorCode::SFTP(7) | ssh2::ErrorCode::Session(_) => Fail::Transport(e.to_string()),
            _ => Fail::Other(e.to_string()),
        }
    }
}

pub struct TreeCtl<'a> {
    pub cancel: &'a dyn Fn() -> bool,
    pub tick: &'a dyn Fn(&str),
    pub depth: usize,
}

#[derive(Default)]
pub struct TreeOut {
    pub removed: u64,
    pub left: Vec<String>,
    pub first: Option<(String, String)>,
    pub cancelled: bool,
}

impl TreeOut {
    fn fail(&mut self, path: &str, f: &Fail) {
        self.left.push(path.to_string());
        if self.first.is_none() {
            self.first = Some((f.code().to_string(), format!("{path}: {}", f.msg())));
        }
    }
}

pub trait Tree {
    fn lstat(&self, p: &str) -> Result<Meta, Fail>;
    fn stat(&self, p: &str) -> Result<Meta, Fail>;
    fn list(&self, p: &str) -> Result<Vec<String>, Fail>;
    fn list_meta(&self, p: &str) -> Result<Vec<(String, Option<Meta>)>, Fail> {
        Ok(self.list(p)?.into_iter().map(|n| (n, None)).collect())
    }
    fn unlink(&self, p: &str) -> Result<(), Fail>;
    fn rmdir(&self, p: &str) -> Result<(), Fail>;
    fn readlink(&self, p: &str) -> Result<String, Fail>;
    fn bulk(&self) -> bool {
        false
    }
    fn remove_tree(&self, _p: &str, _c: &TreeCtl) -> TreeOut {
        TreeOut { first: Some(("FAILED".into(), "unsupported".into())), ..TreeOut::default() }
    }
    fn join(&self, dir: &str, name: &str) -> String {
        format!("{}/{}", dir.trim_end_matches('/'), name)
    }
}

pub trait Ops: Tree {
    fn copy_file(&self, from: &str, to: &str, o: Opts) -> Result<Written, String>;
    fn make_dir(&self, p: &str) -> Result<(), Fail>;
    fn write_empty(&self, p: &str) -> Result<Written, String>;
    fn rename_raw(&self, from: &str, to: &str) -> Result<(), String>;
    fn same_object(&self, a: &str, b: &str) -> bool;
    fn same_file(&self, a: &str, b: &str) -> bool;
    fn real(&self, p: &str) -> Option<String>;
    fn local(&self) -> bool;
}

fn exists(t: &dyn Tree, p: &str) -> bool {
    !matches!(t.lstat(p), Err(Fail::Missing(_)))
}

const WIN_RESERVED: [&str; 32] = [
    "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$", "COM0", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "COM\u{b9}",
    "COM\u{b2}", "COM\u{b3}", "LPT0", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9", "LPT\u{b9}", "LPT\u{b2}", "LPT\u{b3}",
];

fn path_err(reason: &str) -> String {
    format!("{ERR_PATH}\t{reason}")
}

pub fn valid_name_for(local: bool, windows: bool, name: &str) -> Result<(), String> {
    if name.contains('\u{FFFD}') {
        return Err(ERR_UTF8.into());
    }
    if name.is_empty() || name == "." || name == ".." || name.len() > NAME_MAX || name.contains(['/', '\0']) {
        return Err(ERR_PATH.into());
    }
    if !local && name.contains('\\') {
        return Err(path_err("backslash"));
    }
    if local && windows {
        if name.contains(['\\', ':', '<', '>', '"', '|', '?', '*']) || name.chars().any(|c| c.is_control()) {
            return Err(path_err("chars"));
        }
        if name.ends_with('.') || name.ends_with(' ') {
            return Err(path_err("trailing"));
        }
        let stem = name.split('.').next().unwrap_or("").trim_end().to_uppercase();
        if WIN_RESERVED.contains(&stem.as_str()) {
            return Err(path_err("reserved"));
        }
    }
    Ok(())
}

pub fn valid_name(local: bool, name: &str) -> Result<(), String> {
    valid_name_for(local, cfg!(windows), name)
}
pub fn valid_dir(local: bool, dir: &str) -> Result<(), String> {
    if dir.is_empty() || dir.contains('\0') {
        return Err(ERR_PATH.into());
    }
    let sep_win = local && cfg!(windows);
    let abs = if local { std::path::Path::new(dir).is_absolute() } else { dir.starts_with('/') };
    if !abs {
        return Err(ERR_PATH.into());
    }
    let parts: Vec<&str> = if sep_win { dir.split(['/', '\\']).collect() } else { dir.split('/').collect() };
    let last = parts.len().saturating_sub(1);
    for (i, p) in parts.iter().enumerate() {
        if *p == "." || *p == ".." {
            return Err(ERR_PATH.into());
        }
        if p.is_empty() && !local && i != 0 && i != last {
            return Err(ERR_PATH.into());
        }
    }
    Ok(())
}

pub fn valid_path(local: bool, path: &str) -> Result<(), String> {
    valid_dir(local, path)
}

#[derive(Clone, Debug)]
pub struct Progress {
    pub done: u64,
    pub total: u64,
    pub name: String,
}

pub type OpMap = Mutex<Option<HashMap<String, Arc<AtomicBool>>>>;
static OPS: OpMap = Mutex::new(None);

pub struct OpGuard(String);

impl Drop for OpGuard {
    fn drop(&mut self) {
        if let Some(m) = OPS.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            m.remove(&self.0);
        }
    }
}

pub fn begin(op_id: &str) -> Result<(Arc<AtomicBool>, OpGuard), String> {
    if op_id.is_empty() || op_id.len() > 64 {
        return Err(ERR_PATH.into());
    }
    let mut g = OPS.lock().unwrap_or_else(|e| e.into_inner());
    let m = g.get_or_insert_with(HashMap::new);
    if m.contains_key(op_id) {
        return Err(ERR_BUSY.into());
    }
    let flag = Arc::new(AtomicBool::new(false));
    m.insert(op_id.to_string(), flag.clone());
    Ok((flag, OpGuard(op_id.to_string())))
}

pub fn cancel(op_id: &str) -> bool {
    match OPS.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|m| m.get(op_id)) {
        Some(f) => {
            f.store(true, Ordering::SeqCst);
            true
        }
        None => false,
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Expect {
    pub size: u64,
    pub mtime: u64,
    #[serde(default)]
    pub mtime_ns: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ManifestEntry {
    pub path: String,
    pub ftype: Node,
    pub size: u64,
    pub mtime: u64,
}

pub const MANIFEST_MAX: usize = 20_000;

#[derive(Clone, Debug, Deserialize)]
pub struct Target {
    pub name: String,
    pub ftype: String,
    #[serde(default)]
    pub recursive: bool,
    #[serde(default)]
    pub expect: Option<Expect>,
    #[serde(default)]
    pub manifest: Option<Vec<ManifestEntry>>,
}

fn manifest_walk(t: &dyn Tree, path: &str, rel: &str, depth: usize, out: &mut Vec<ManifestEntry>, cancel: &dyn Fn() -> bool) -> Result<(), Fail> {
    if depth > MAX_DEPTH {
        return Err(Fail::Other(ERR_TOO_DEEP.into()));
    }
    if cancel() {
        return Err(Fail::Other(ERR_CANCELLED.into()));
    }
    let mut entries = t.list_meta(path)?;
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    for (n, known) in entries {
        let full = t.join(path, &n);
        let r = if rel.is_empty() { n.clone() } else { format!("{rel}/{n}") };
        let m = match known {
            Some(m) => m,
            None => t.lstat(&full)?,
        };
        if out.len() >= MANIFEST_MAX {
            return Err(Fail::Other(ERR_TOO_MANY.into()));
        }
        out.push(ManifestEntry { path: r.clone(), ftype: m.node, size: m.size, mtime: m.mtime });
        if m.node == Node::Dir {
            manifest_walk(t, &full, &r, depth + 1, out, cancel)?;
        }
    }
    Ok(())
}

pub fn tree_manifest_at(t: &dyn Tree, path: &str, cancel: &dyn Fn() -> bool) -> Result<Vec<ManifestEntry>, Fail> {
    let mut out = Vec::new();
    manifest_walk(t, path, "", 0, &mut out, cancel)?;
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

pub fn tree_manifest(t: &dyn Tree, local: bool, dir: &str, name: &str) -> Result<Vec<ManifestEntry>, String> {
    tree_manifest_with(t, local, dir, name, &|| false)
}

pub fn tree_manifest_with(t: &dyn Tree, local: bool, dir: &str, name: &str, cancel: &dyn Fn() -> bool) -> Result<Vec<ManifestEntry>, String> {
    valid_dir(local, dir)?;
    valid_name(local, name)?;
    let path = t.join(dir, name);
    match t.lstat(&path) {
        Ok(m) if m.node == Node::Dir => {}
        Ok(_) => return Err(ERR_PATH.into()),
        Err(f) => return Err(f.msg().to_string()),
    }
    tree_manifest_at(t, &path, cancel).map_err(|f| match f {
        Fail::Missing(_) => ERR_NOT_FOUND.to_string(),
        f => f.msg().to_string(),
    })
}

fn unchanged(t: &dyn Tree, path: &str, it: &Target, m: &Meta, cancel: &dyn Fn() -> bool) -> Result<bool, Fail> {
    if let Some(e) = &it.expect {
        if m.node != Node::File || m.size != e.size || m.mtime != e.mtime || e.mtime_ns.is_some_and(|n| n != m.mtime_ns) {
            return Ok(false);
        }
    }
    if let Some(want) = &it.manifest {
        if m.node != Node::Dir {
            return Ok(false);
        }
        let mut want = want.clone();
        want.sort_by(|a, b| a.path.cmp(&b.path));
        return Ok(tree_manifest_at(t, path, cancel)? == want);
    }
    Ok(true)
}

pub fn guard_state(t: &dyn Tree, path: &str, it: &Target, m: &Meta, r: &mut ItemReport, report: &mut RemoveReport, cancel: &dyn Fn() -> bool) -> bool {
    match unchanged(t, path, it, m, cancel) {
        Err(Fail::Other(c)) if c == ERR_CANCELLED => {
            report.unknown = true;
            report.cancelled = true;
            r.status = Status::Unknown;
            r.code = Some(ERR_CANCELLED.into());
            false
        }
        Ok(true) => true,
        Ok(false) => {
            r.status = Status::Changed;
            r.code = Some("CHANGED".into());
            false
        }
        Err(Fail::Transport(msg)) => {
            report.unknown = true;
            r.status = Status::Unknown;
            r.code = Some("UNKNOWN".into());
            r.message = Some(msg);
            false
        }
        Err(f) => {
            r.status = Status::Failed;
            r.code = Some(f.code().into());
            r.message = Some(f.msg().to_string());
            r.left.push(path.to_string());
            false
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Removed,
    Partial,
    Failed,
    Unknown,
    NotStarted,
    Cancelled,
    Changed,
    Missing,
    Unavailable,
    DeletedPermanently,
    NotEmpty,
}

#[derive(Clone, Debug, Serialize)]
pub struct ItemReport {
    pub name: String,
    pub path: String,
    pub status: Status,
    pub removed: u64,
    pub left: Vec<String>,
    pub code: Option<String>,
    pub message: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct RemoveReport {
    pub items: Vec<ItemReport>,
    pub removed: u64,
    pub unknown: bool,
    pub cancelled: bool,
}

enum Stop {
    Transport(String),
    Cancelled,
}

#[derive(Default)]
struct Walk {
    removed: u64,
    left: Vec<String>,
    first: Option<(String, String)>,
}

impl Walk {
    fn fail(&mut self, path: &str, f: &Fail) {
        self.left.push(path.to_string());
        if self.first.is_none() {
            self.first = Some((f.code().to_string(), format!("{path}: {}", f.msg())));
        }
    }
}

struct Run<'a> {
    t: &'a dyn Tree,
    cancel: &'a AtomicBool,
    done: Cell<u64>,
    total: u64,
    progress: &'a dyn Fn(&Progress),
}

impl Run<'_> {
    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }

    fn tick(&self, w: &mut Walk, name: &str, force: bool) {
        w.removed += 1;
        let d = self.done.get() + 1;
        self.done.set(d);
        if force || d % 20 == 0 {
            (self.progress)(&Progress { done: d, total: self.total, name: name.to_string() });
        }
    }

    fn still_dir(&self, path: &str, w: &mut Walk) -> Result<bool, Stop> {
        match self.t.lstat(path) {
            Ok(m) if m.node == Node::Dir => Ok(true),
            Ok(_) => {
                w.fail(path, &Fail::Other("CHANGED".into()));
                Ok(false)
            }
            Err(Fail::Missing(_)) => Ok(false),
            Err(Fail::Transport(m)) => Err(Stop::Transport(m)),
            Err(f) => {
                w.fail(path, &f);
                Ok(false)
            }
        }
    }

    fn bulk(&self, path: &str, depth: usize, w: &mut Walk) -> Result<bool, Stop> {
        let cancel = || self.cancelled();
        let tick = |name: &str| {
            let d = self.done.get() + 1;
            self.done.set(d);
            if d % 20 == 0 {
                (self.progress)(&Progress { done: d, total: self.total, name: name.to_string() });
            }
        };
        let out = self.t.remove_tree(path, &TreeCtl { cancel: &cancel, tick: &tick, depth });
        w.removed += out.removed;
        w.left.extend(out.left);
        if w.first.is_none() {
            w.first = out.first.clone();
        }
        (self.progress)(&Progress { done: self.done.get(), total: self.total, name: path.to_string() });
        if out.cancelled {
            return Err(Stop::Cancelled);
        }
        Ok(out.first.is_none())
    }

    fn entry(&self, path: &str, depth: usize, w: &mut Walk) -> Result<bool, Stop> {
        let meta = match self.t.lstat(path) {
            Ok(m) => m,
            Err(Fail::Missing(_)) => return Ok(true),
            Err(Fail::Transport(m)) => return Err(Stop::Transport(m)),
            Err(f) => {
                w.fail(path, &f);
                return Ok(false);
            }
        };
        if meta.node == Node::Dir {
            return self.dir(path, depth, w);
        }
        match self.t.unlink(path) {
            Ok(()) => {
                self.tick(w, path, false);
                Ok(true)
            }
            Err(Fail::Missing(_)) => Ok(true),
            Err(Fail::Transport(m)) => Err(Stop::Transport(m)),
            Err(f) => {
                w.fail(path, &f);
                Ok(false)
            }
        }
    }

    fn dir(&self, path: &str, depth: usize, w: &mut Walk) -> Result<bool, Stop> {
        if depth > MAX_DEPTH {
            w.fail(path, &Fail::Other(ERR_TOO_DEEP.into()));
            return Ok(false);
        }
        if self.t.bulk() {
            return self.bulk(path, depth, w);
        }
        let names = match self.t.list(path) {
            Ok(n) => n,
            Err(Fail::Missing(_)) => return Ok(true),
            Err(Fail::Transport(m)) => return Err(Stop::Transport(m)),
            Err(f) => {
                w.fail(path, &f);
                return Ok(false);
            }
        };
        if !self.still_dir(path, w)? {
            return Ok(false);
        }
        let mut clean = true;
        for (i, n) in names.iter().enumerate() {
            let rest = |w: &mut Walk| {
                for r in &names[i..] {
                    w.left.push(self.t.join(path, r));
                }
                w.left.push(path.to_string());
            };
            if self.cancelled() {
                rest(w);
                return Err(Stop::Cancelled);
            }
            match self.entry(&self.t.join(path, n), depth + 1, w) {
                Ok(true) => {}
                Ok(false) => clean = false,
                Err(Stop::Cancelled) => {
                    for r in &names[i + 1..] {
                        w.left.push(self.t.join(path, r));
                    }
                    w.left.push(path.to_string());
                    return Err(Stop::Cancelled);
                }
                Err(s) => return Err(s),
            }
        }
        if !clean {
            w.left.push(path.to_string());
            return Ok(false);
        }
        if !self.still_dir(path, w)? {
            return Ok(false);
        }
        match self.t.rmdir(path) {
            Ok(()) => {
                self.tick(w, path, false);
                Ok(true)
            }
            Err(Fail::Missing(_)) => Ok(true),
            Err(Fail::Transport(m)) => Err(Stop::Transport(m)),
            Err(f) => {
                w.fail(path, &f);
                Ok(false)
            }
        }
    }
}

pub fn expected_ok(expect: &str, node: Node) -> bool {
    match expect {
        "nondir" => node != Node::Dir,
        "dir" => node == Node::Dir,
        "link" => node == Node::Link,
        "file" => node == Node::File,
        _ => false,
    }
}

fn scan(t: &dyn Tree, path: &str, depth: usize, count: &mut usize) -> Result<(), String> {
    if depth > MAX_DEPTH {
        return Err(ERR_TOO_DEEP.into());
    }
    *count += 1;
    if *count > MAX_OBJECTS {
        return Err(ERR_TOO_MANY.into());
    }
    let meta = match t.lstat(path) {
        Ok(m) => m,
        Err(Fail::Transport(m)) => return Err(m),
        Err(_) => return Ok(()),
    };
    if meta.node != Node::Dir {
        return Ok(());
    }
    match t.list(path) {
        Ok(names) => {
            for n in names {
                scan(t, &t.join(path, &n), depth + 1, count)?;
            }
            Ok(())
        }
        Err(Fail::Transport(m)) => Err(m),
        Err(_) => Ok(()),
    }
}

pub fn check_targets(local: bool, dir: &str, items: &[Target]) -> Result<(), String> {
    valid_dir(local, dir)?;
    if items.is_empty() || items.len() > MAX_OBJECTS {
        return Err(ERR_PATH.into());
    }
    let mut seen = std::collections::HashSet::new();
    for it in items {
        valid_name(local, &it.name)?;
        if !["dir", "file", "link", "nondir"].contains(&it.ftype.as_str()) || !seen.insert(it.name.as_str()) {
            return Err(ERR_PATH.into());
        }
    }
    Ok(())
}

fn flat_dir(t: &dyn Tree, path: &str, r: &mut ItemReport, report: &mut RemoveReport) {
    let unknown = |r: &mut ItemReport, report: &mut RemoveReport, m: String| {
        report.unknown = true;
        r.status = Status::Unknown;
        r.code = Some("UNKNOWN".into());
        r.message = Some(m);
    };
    let failed = |r: &mut ItemReport, f: &Fail| {
        r.status = Status::Failed;
        r.code = Some(f.code().into());
        r.message = Some(f.msg().to_string());
        r.left.push(path.to_string());
    };
    let not_empty = |r: &mut ItemReport| {
        r.status = Status::NotEmpty;
        r.code = Some("NOT_EMPTY".into());
        r.left.push(path.to_string());
    };
    match t.list(path) {
        Ok(l) if !l.is_empty() => return not_empty(r),
        Ok(_) => {}
        Err(Fail::Missing(m)) => {
            r.status = Status::Missing;
            r.code = Some(ERR_NOT_FOUND.into());
            r.message = Some(m);
            return;
        }
        Err(Fail::Transport(m)) => return unknown(r, report, m),
        Err(f) => return failed(r, &f),
    }
    match t.rmdir(path) {
        Ok(()) => {
            r.status = Status::Removed;
            r.removed = 1;
            report.removed += 1;
        }
        Err(Fail::Missing(_)) => r.status = Status::Removed,
        Err(Fail::Transport(m)) => unknown(r, report, m),
        Err(f) => match t.list(path) {
            Ok(l) if !l.is_empty() => not_empty(r),
            _ => failed(r, &f),
        },
    }
}

pub fn remove_all(
    t: &dyn Tree,
    local: bool,
    dir: &str,
    items: &[Target],
    cancel: &AtomicBool,
    progress: &dyn Fn(&Progress),
) -> Result<RemoveReport, String> {
    check_targets(local, dir, items)?;
    let mut count = 0;
    for it in items {
        if it.ftype == "dir" && !it.recursive {
            count += 1;
        } else {
            scan(t, &t.join(dir, &it.name), 0, &mut count)?;
        }
    }
    let run = Run { t, cancel, done: Cell::new(0), total: count as u64, progress };
    let mut report = RemoveReport { items: Vec::new(), removed: 0, unknown: false, cancelled: false };
    for it in items {
        let path = t.join(dir, &it.name);
        let mut r = ItemReport {
            name: it.name.clone(),
            path: path.clone(),
            status: Status::NotStarted,
            removed: 0,
            left: Vec::new(),
            code: None,
            message: None,
        };
        if report.unknown {
            report.items.push(r);
            continue;
        }
        if report.cancelled || run.cancelled() {
            report.cancelled = true;
            r.status = Status::Cancelled;
            r.code = Some(ERR_CANCELLED.into());
            report.items.push(r);
            continue;
        }
        let meta = match t.lstat(&path) {
            Ok(m) => Some(m),
            Err(Fail::Missing(m)) => {
                r.status = Status::Missing;
                r.code = Some(ERR_NOT_FOUND.into());
                r.message = Some(m);
                None
            }
            Err(Fail::Transport(m)) => {
                report.unknown = true;
                r.status = Status::Unknown;
                r.code = Some("UNKNOWN".into());
                r.message = Some(m);
                None
            }
            Err(f) => {
                r.status = Status::Failed;
                r.code = Some(f.code().into());
                r.message = Some(f.msg().to_string());
                r.left.push(path.clone());
                None
            }
        };
        let Some(meta) = meta else {
            report.items.push(r);
            continue;
        };
        if !expected_ok(&it.ftype, meta.node) {
            r.status = Status::Changed;
            r.code = Some("CHANGED".into());
            report.items.push(r);
            continue;
        }
        if !guard_state(t, &path, it, &meta, &mut r, &mut report, &|| run.cancelled()) {
            report.items.push(r);
            continue;
        }
        if it.ftype == "dir" && !it.recursive {
            flat_dir(t, &path, &mut r, &mut report);
            run.done.set(run.done.get() + 1);
            (run.progress)(&Progress { done: run.done.get(), total: run.total, name: it.name.clone() });
            report.items.push(r);
            continue;
        }
        let mut w = Walk::default();
        let res = run.entry(&path, 0, &mut w);
        r.removed = w.removed;
        report.removed += w.removed;
        match res {
            Ok(true) => r.status = Status::Removed,
            Ok(false) => {
                r.status = if w.removed > 0 { Status::Partial } else { Status::Failed };
                if let Some((c, m)) = w.first {
                    r.code = Some(c);
                    r.message = Some(m);
                }
                r.left = w.left;
            }
            Err(Stop::Cancelled) => {
                report.cancelled = true;
                r.status = if w.removed > 0 { Status::Partial } else { Status::Cancelled };
                r.code = Some(ERR_CANCELLED.into());
                r.left = w.left;
            }
            Err(Stop::Transport(m)) => {
                report.unknown = true;
                r.status = Status::Unknown;
                r.code = Some("UNKNOWN".into());
                r.message = Some(m);
            }
        }
        (run.progress)(&Progress { done: run.done.get(), total: run.total, name: it.name.clone() });
        report.items.push(r);
    }
    Ok(report)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub name: String,
    pub path: String,
    pub ftype: Node,
    pub size: u64,
    pub mtime: u64,
    pub mtime_ns: u32,
    pub mode: u32,
    pub perms: String,
    pub owner: String,
    pub children: Option<usize>,
    pub target: Option<String>,
    pub error: Option<String>,
}

pub fn stat_one(t: &dyn Tree, path: &str, name: &str, follow: bool, owner: &dyn Fn(Option<u32>) -> String) -> Info {
    let mut info = Info {
        name: name.to_string(),
        path: path.to_string(),
        ftype: Node::Other,
        size: 0,
        mtime: 0,
        mtime_ns: 0,
        mode: 0,
        perms: String::new(),
        owner: String::new(),
        children: None,
        target: None,
        error: None,
    };
    let meta = match if follow { t.stat(path) } else { t.lstat(path) } {
        Ok(m) => m,
        Err(Fail::Missing(_)) => {
            info.error = Some(ERR_NOT_FOUND.into());
            return info;
        }
        Err(f) => {
            info.error = Some(f.msg().to_string());
            return info;
        }
    };
    info.ftype = meta.node;
    info.size = meta.size;
    info.mtime = meta.mtime;
    info.mtime_ns = meta.mtime_ns;
    info.mode = meta.mode;
    info.perms = crate::ssh::perms_string(meta.mode & 0o777, meta.node == Node::Dir, meta.node == Node::Link);
    info.owner = owner(meta.uid);
    match meta.node {
        Node::Dir => info.children = t.list(path).ok().map(|l| l.len()),
        Node::Link => info.target = t.readlink(path).ok(),
        _ => {}
    }
    info
}

pub fn inspect(
    t: &dyn Tree,
    local: bool,
    dir: &str,
    names: &[String],
    owner: &dyn Fn(Option<u32>) -> String,
) -> Result<Vec<Info>, String> {
    valid_dir(local, dir)?;
    if names.is_empty() || names.len() > MAX_OBJECTS {
        return Err(ERR_PATH.into());
    }
    for n in names {
        valid_name(local, n)?;
    }
    Ok(names.iter().map(|n| stat_one(t, &t.join(dir, n), n, false, owner)).collect())
}

pub fn stat_path(t: &dyn Tree, local: bool, path: &str, follow: bool, owner: &dyn Fn(Option<u32>) -> String) -> Result<Info, String> {
    valid_path(local, path)?;
    let name = path.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or("").to_string();
    Ok(stat_one(t, path, &name, follow, owner))
}

pub fn make_dir(fs: &dyn Ops, dir: &str, name: &str) -> Result<(), String> {
    valid_dir(fs.local(), dir)?;
    valid_name(fs.local(), name)?;
    let p = fs.join(dir, name);
    if exists(fs, &p) {
        return Err(atomic::ERR_CONFLICT.into());
    }
    fs.make_dir(&p).map_err(|e| if exists(fs, &p) { atomic::ERR_CONFLICT.to_string() } else { e.msg().to_string() })
}

pub fn create_file(fs: &dyn Ops, dir: &str, name: &str) -> Result<Written, String> {
    valid_dir(fs.local(), dir)?;
    valid_name(fs.local(), name)?;
    fs.write_empty(&fs.join(dir, name))
}

fn inside(parent: &str, child: &str) -> bool {
    let p = parent.trim_end_matches(['/', '\\']);
    child == p || (child.starts_with(p) && matches!(child.as_bytes().get(p.len()), Some(b'/') | Some(b'\\')))
}

fn same_or_inside(fs: &dyn Ops, src: &str, to_dir: &str) -> bool {
    match (fs.real(src), fs.real(to_dir)) {
        (Some(s), Some(d)) => inside(&s, &d),
        _ => false,
    }
}

pub fn move_item(fs: &dyn Ops, from_dir: &str, from_name: &str, to_dir: &str, to_name: &str) -> Result<(), String> {
    let local = fs.local();
    valid_dir(local, from_dir)?;
    valid_dir(local, to_dir)?;
    valid_name(local, from_name)?;
    valid_name(local, to_name)?;
    let src = fs.join(from_dir, from_name);
    let dst = fs.join(to_dir, to_name);
    if inside(&src, to_dir) {
        return Err(ERR_INSIDE.into());
    }
    let meta = fs.lstat(&src).map_err(|e| match e {
        Fail::Missing(_) => ERR_NOT_FOUND.to_string(),
        f => f.msg().to_string(),
    })?;
    if meta.node == Node::Dir && same_or_inside(fs, &src, to_dir) {
        return Err(ERR_INSIDE.into());
    }
    if src == dst {
        return Err(atomic::ERR_CONFLICT.into());
    }
    if exists(fs, &dst) {
        let case_only = local && from_dir == to_dir && from_name.to_lowercase() == to_name.to_lowercase() && fs.same_object(&src, &dst);
        if !case_only {
            return Err(atomic::ERR_CONFLICT.into());
        }
    }
    fs.rename_raw(&src, &dst).map_err(|e| {
        if e != ERR_EXDEV && exists(fs, &dst) && exists(fs, &src) {
            atomic::ERR_CONFLICT.to_string()
        } else {
            e
        }
    })
}

struct Snap {
    name: String,
    node: Node,
    kids: Vec<Snap>,
}

fn snapshot(t: &dyn Tree, path: &str, name: &str, depth: usize, files: &mut usize, objects: &mut usize) -> Result<Snap, String> {
    if depth > MAX_DEPTH {
        return Err(ERR_TOO_DEEP.into());
    }
    *objects += 1;
    if *objects > MAX_OBJECTS {
        return Err(ERR_TOO_MANY.into());
    }
    let meta = t.lstat(path).map_err(|f| f.msg().to_string())?;
    let mut s = Snap { name: name.to_string(), node: meta.node, kids: Vec::new() };
    match meta.node {
        Node::Dir => {
            for c in t.list(path).map_err(|e| e.msg().to_string())? {
                s.kids.push(snapshot(t, &t.join(path, &c), &c, depth + 1, files, objects)?);
            }
        }
        Node::Link => {}
        _ => *files += 1,
    }
    Ok(s)
}

struct CopyRun<'a> {
    fs: &'a dyn Ops,
    o: Opts,
    cancel: &'a AtomicBool,
    total: u64,
    progress: &'a dyn Fn(&Progress),
}

impl CopyRun<'_> {
    fn target_state(&self, src: &str, dst: &str) -> Result<Option<Meta>, String> {
        match self.fs.lstat(dst) {
            Ok(m) => {
                if self.o.mode == WriteMode::Replace {
                    if m.node == Node::Link {
                        return Err(atomic::ERR_CONFLICT.into());
                    }
                    if self.fs.same_file(src, dst) {
                        return Err(ERR_SAME.into());
                    }
                }
                Ok(Some(m))
            }
            Err(Fail::Missing(_)) => Ok(None),
            Err(f) => Err(f.msg().to_string()),
        }
    }

    fn node(&self, snap: &Snap, src: &str, dst: &str, agg: &mut DirResult) -> Result<(), String> {
        if self.cancel.load(Ordering::SeqCst) {
            return Err(agg.ctx(ERR_CANCELLED.into()));
        }
        match snap.node {
            Node::Link => {
                agg.skipped.push(src.to_string());
                Ok(())
            }
            Node::Dir => {
                self.make(src, dst).map_err(|e| agg.ctx(e))?;
                for k in &snap.kids {
                    self.node(k, &self.fs.join(src, &k.name), &self.fs.join(dst, &k.name), agg)?;
                }
                Ok(())
            }
            _ => {
                self.target_state(src, dst).map_err(|e| agg.ctx(e))?;
                let w = self.fs.copy_file(src, dst, self.o).map_err(|e| agg.ctx(e))?;
                agg.add(&w, "");
                (self.progress)(&Progress { done: agg.count as u64, total: self.total, name: src.to_string() });
                Ok(())
            }
        }
    }

    fn make(&self, src: &str, dst: &str) -> Result<(), String> {
        match self.target_state(src, dst)? {
            Some(m) if self.o.mode == WriteMode::Replace && m.node == Node::Dir => Ok(()),
            Some(_) => Err(atomic::ERR_CONFLICT.into()),
            None => self.fs.make_dir(dst).map_err(|e| if exists(self.fs, dst) { atomic::ERR_CONFLICT.to_string() } else { e.msg().to_string() }),
        }
    }
}

pub fn copy_item(
    fs: &dyn Ops,
    from_dir: &str,
    from_name: &str,
    to_dir: &str,
    to_name: &str,
    o: Opts,
    cancel: &AtomicBool,
    progress: &dyn Fn(&Progress),
) -> Result<DirResult, String> {
    let local = fs.local();
    valid_dir(local, from_dir)?;
    valid_dir(local, to_dir)?;
    valid_name(local, from_name)?;
    valid_name(local, to_name)?;
    let src = fs.join(from_dir, from_name);
    let dst = fs.join(to_dir, to_name);
    if src == dst {
        return Err(atomic::ERR_CONFLICT.into());
    }
    if inside(&src, &dst) {
        return Err(ERR_INSIDE.into());
    }
    let meta = fs.lstat(&src).map_err(|e| match e {
        Fail::Missing(_) => ERR_NOT_FOUND.to_string(),
        f => f.msg().to_string(),
    })?;
    if meta.node == Node::Dir && same_or_inside(fs, &src, to_dir) {
        return Err(ERR_INSIDE.into());
    }
    let (mut files, mut objects) = (0, 0);
    let snap = snapshot(fs, &src, from_name, 0, &mut files, &mut objects)?;
    let run = CopyRun { fs, o, cancel, total: files as u64, progress };
    let mut agg = DirResult::default();
    run.node(&snap, &src, &dst, &mut agg)?;
    Ok(agg)
}

pub struct LocalFs;

fn local_meta(m: &std::fs::Metadata) -> Meta {
    let ft = m.file_type();
    let node = if ft.is_symlink() {
        Node::Link
    } else if ft.is_dir() {
        Node::Dir
    } else if ft.is_file() {
        Node::File
    } else {
        Node::Other
    };
    let (mtime, mtime_ns) = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| (d.as_secs(), d.subsec_nanos()))
        .unwrap_or((0, 0));
    #[cfg(unix)]
    let (mode, uid) = {
        use std::os::unix::fs::MetadataExt;
        (m.mode() & 0o7777, Some(m.uid()))
    };
    #[cfg(not(unix))]
    let (mode, uid) = (0, None);
    Meta { node, size: m.len(), mtime, mtime_ns, mode, uid }
}

#[cfg(unix)]
fn is_exdev(e: &std::io::Error) -> bool {
    e.raw_os_error() == Some(18)
}

#[cfg(windows)]
fn is_exdev(e: &std::io::Error) -> bool {
    e.raw_os_error() == Some(17)
}

#[cfg(not(any(unix, windows)))]
fn is_exdev(_: &std::io::Error) -> bool {
    false
}

#[cfg(unix)]
fn file_id(p: &str, follow: bool) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let m = if follow { std::fs::metadata(p) } else { std::fs::symlink_metadata(p) }.ok()?;
    Some((m.dev(), m.ino()))
}

#[cfg(windows)]
fn file_id(p: &str, follow: bool) -> Option<(u64, u64)> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    };
    let mut o = std::fs::OpenOptions::new();
    o.access_mode(0).custom_flags(FILE_FLAG_BACKUP_SEMANTICS | if follow { 0 } else { FILE_FLAG_OPEN_REPARSE_POINT });
    let f = o.open(p).ok()?;
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(f.as_raw_handle() as _, &mut info) } == 0 {
        return None;
    }
    Some((info.dwVolumeSerialNumber as u64, ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64))
}

#[cfg(not(any(unix, windows)))]
fn file_id(_: &str, _: bool) -> Option<(u64, u64)> {
    None
}

#[cfg(target_os = "linux")]
fn rename_noreplace(from: &str, to: &str) -> Option<std::io::Result<()>> {
    use std::os::unix::ffi::OsStrExt;
    let a = std::ffi::CString::new(std::ffi::OsStr::new(from).as_bytes()).ok()?;
    let b = std::ffi::CString::new(std::ffi::OsStr::new(to).as_bytes()).ok()?;
    let r = unsafe { libc::syscall(libc::SYS_renameat2, libc::AT_FDCWD, a.as_ptr(), libc::AT_FDCWD, b.as_ptr(), 1u32) };
    if r == 0 {
        return Some(Ok(()));
    }
    let e = std::io::Error::last_os_error();
    match e.raw_os_error() {
        Some(libc::ENOSYS) | Some(libc::EINVAL) | Some(libc::EPERM) => None,
        _ => Some(Err(e)),
    }
}

#[cfg(target_os = "macos")]
fn rename_noreplace(from: &str, to: &str) -> Option<std::io::Result<()>> {
    extern "C" {
        fn renamex_np(from: *const libc::c_char, to: *const libc::c_char, flags: libc::c_uint) -> libc::c_int;
    }
    use std::os::unix::ffi::OsStrExt;
    let a = std::ffi::CString::new(std::ffi::OsStr::new(from).as_bytes()).ok()?;
    let b = std::ffi::CString::new(std::ffi::OsStr::new(to).as_bytes()).ok()?;
    let r = unsafe { renamex_np(a.as_ptr(), b.as_ptr(), 0x4) };
    if r == 0 {
        return Some(Ok(()));
    }
    let e = std::io::Error::last_os_error();
    match e.raw_os_error() {
        Some(libc::ENOTSUP) | Some(libc::EINVAL) | Some(libc::ENOSYS) => None,
        _ => Some(Err(e)),
    }
}

#[cfg(any(windows, test))]
fn verbatim_path(p: &str) -> String {
    let s = p.replace('/', "\\");
    if s.starts_with("\\\\?\\") || s.starts_with("\\\\.\\") {
        s
    } else if let Some(rest) = s.strip_prefix("\\\\") {
        format!("\\\\?\\UNC\\{rest}")
    } else {
        format!("\\\\?\\{s}")
    }
}

#[cfg(windows)]
fn rename_noreplace(from: &str, to: &str) -> Option<std::io::Result<()>> {
    use std::os::windows::ffi::OsStrExt;
    let wide = |s: &str| std::ffi::OsStr::new(&verbatim_path(s)).encode_wide().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let (a, b) = (wide(from), wide(to));
    let ok = unsafe { windows_sys::Win32::Storage::FileSystem::MoveFileExW(a.as_ptr(), b.as_ptr(), 0) };
    Some(if ok != 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) })
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn rename_noreplace(_: &str, _: &str) -> Option<std::io::Result<()>> {
    None
}

#[cfg(unix)]
mod rmtree {
    use super::*;
    use std::ffi::{CStr, CString, OsStr};
    use std::os::unix::ffi::OsStrExt;
    use std::path::{Path, PathBuf};

    struct Fd(libc::c_int);

    impl Drop for Fd {
        fn drop(&mut self) {
            unsafe { libc::close(self.0) };
        }
    }

    fn names(fd: libc::c_int) -> std::io::Result<Vec<CString>> {
        let d = unsafe { libc::dup(fd) };
        if d < 0 {
            return Err(std::io::Error::last_os_error());
        }
        let dir = unsafe { libc::fdopendir(d) };
        if dir.is_null() {
            let e = std::io::Error::last_os_error();
            unsafe { libc::close(d) };
            return Err(e);
        }
        let mut out = Vec::new();
        loop {
            clear_errno();
            let ent = unsafe { libc::readdir(dir) };
            if ent.is_null() {
                let e = std::io::Error::last_os_error();
                unsafe { libc::closedir(dir) };
                return if e.raw_os_error().unwrap_or(0) == 0 { Ok(out) } else { Err(e) };
            }
            let n = unsafe { CStr::from_ptr((*ent).d_name.as_ptr()) };
            if n.to_bytes() != b"." && n.to_bytes() != b".." {
                out.push(n.to_owned());
            }
        }
    }

    fn clear_errno() {
        #[cfg(any(target_os = "linux", target_os = "android"))]
        unsafe {
            *libc::__errno_location() = 0;
        }
        #[cfg(any(target_os = "macos", target_os = "ios", target_os = "freebsd"))]
        unsafe {
            *libc::__error() = 0;
        }
    }

    fn child(path: &Path, n: &CStr) -> PathBuf {
        path.join(OsStr::from_bytes(n.to_bytes()))
    }

    fn text(p: &Path) -> String {
        p.to_string_lossy().into_owned()
    }

    struct W<'a, 'b> {
        c: &'a TreeCtl<'b>,
        out: TreeOut,
    }

    impl W<'_, '_> {
        fn dir(&mut self, parent: libc::c_int, name: &CStr, path: &Path, depth: usize) -> bool {
            let shown = text(path);
            if depth > MAX_DEPTH {
                self.out.fail(&shown, &Fail::Other(ERR_TOO_DEEP.into()));
                return false;
            }
            let raw = unsafe { libc::openat(parent, name.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC) };
            if raw < 0 {
                let e = std::io::Error::last_os_error();
                match e.raw_os_error() {
                    Some(libc::ENOENT) => return true,
                    Some(libc::ELOOP) | Some(libc::ENOTDIR) => self.out.fail(&shown, &Fail::Other("CHANGED".into())),
                    _ => self.out.fail(&shown, &Fail::from(e)),
                }
                return false;
            }
            let fd = Fd(raw);
            let list = match names(fd.0) {
                Ok(l) => l,
                Err(e) => {
                    self.out.fail(&shown, &Fail::from(e));
                    return false;
                }
            };
            let mut clean = true;
            for (i, n) in list.iter().enumerate() {
                if (self.c.cancel)() {
                    self.out.cancelled = true;
                    self.out.left.extend(list[i..].iter().map(|r| text(&child(path, r))));
                    self.out.left.push(shown);
                    return false;
                }
                let cp = child(path, n);
                let cs = text(&cp);
                let mut st: libc::stat = unsafe { std::mem::zeroed() };
                if unsafe { libc::fstatat(fd.0, n.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) } != 0 {
                    let e = std::io::Error::last_os_error();
                    if e.raw_os_error() != Some(libc::ENOENT) {
                        self.out.fail(&cs, &Fail::from(e));
                        clean = false;
                    }
                    continue;
                }
                if st.st_mode & libc::S_IFMT == libc::S_IFDIR {
                    if !self.dir(fd.0, n, &cp, depth + 1) {
                        clean = false;
                        if self.out.cancelled {
                            self.out.left.extend(list[i + 1..].iter().map(|r| text(&child(path, r))));
                            self.out.left.push(shown);
                            return false;
                        }
                    }
                } else if unsafe { libc::unlinkat(fd.0, n.as_ptr(), 0) } == 0 {
                    self.out.removed += 1;
                    (self.c.tick)(&cs);
                } else {
                    let e = std::io::Error::last_os_error();
                    if e.raw_os_error() != Some(libc::ENOENT) {
                        self.out.fail(&cs, &Fail::from(e));
                        clean = false;
                    }
                }
            }
            if !clean {
                self.out.left.push(shown);
                return false;
            }
            if unsafe { libc::unlinkat(parent, name.as_ptr(), libc::AT_REMOVEDIR) } == 0 {
                self.out.removed += 1;
                (self.c.tick)(&shown);
                return true;
            }
            let e = std::io::Error::last_os_error();
            if e.raw_os_error() == Some(libc::ENOENT) {
                return true;
            }
            self.out.fail(&shown, &Fail::from(e));
            false
        }
    }

    pub fn run(p: &str, c: &TreeCtl) -> TreeOut {
        let mut w = W { c, out: TreeOut::default() };
        let path = Path::new(p);
        let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
            w.out.fail(p, &Fail::Other(ERR_PATH.into()));
            return w.out;
        };
        let (Ok(pc), Ok(nc)) = (CString::new(parent.as_os_str().as_bytes()), CString::new(name.as_bytes())) else {
            w.out.fail(p, &Fail::Other(ERR_PATH.into()));
            return w.out;
        };
        let raw = unsafe { libc::open(pc.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC) };
        if raw < 0 {
            let e = std::io::Error::last_os_error();
            if e.raw_os_error() != Some(libc::ENOENT) {
                w.out.fail(p, &Fail::from(e));
            }
            return w.out;
        }
        let pfd = Fd(raw);
        w.dir(pfd.0, &nc, path, c.depth);
        w.out
    }
}

#[cfg(not(unix))]
mod rmtree {
    use super::*;
    use std::path::Path;

    fn survey(p: &Path, depth: usize, out: &mut Vec<String>) {
        if depth > MAX_DEPTH || out.len() > MAX_OBJECTS {
            return;
        }
        let Ok(m) = std::fs::symlink_metadata(p) else { return };
        if m.file_type().is_dir() {
            if let Ok(rd) = std::fs::read_dir(p) {
                for e in rd.flatten() {
                    survey(&e.path(), depth + 1, out);
                }
            }
        }
        out.push(p.to_string_lossy().into_owned());
    }

    pub fn run(p: &str, c: &TreeCtl) -> TreeOut {
        let mut out = TreeOut::default();
        if (c.cancel)() {
            out.cancelled = true;
            out.left.push(p.to_string());
            return out;
        }
        let path = Path::new(p);
        let mut before = Vec::new();
        survey(path, c.depth, &mut before);
        match std::fs::remove_dir_all(path) {
            Ok(()) => {
                out.removed = before.len() as u64;
                for _ in 0..before.len() {
                    (c.tick)(p);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                let mut left = Vec::new();
                survey(path, 0, &mut left);
                out.removed = before.len().saturating_sub(left.len()) as u64;
                for _ in 0..out.removed {
                    (c.tick)(p);
                }
                if left.is_empty() {
                    left.push(p.to_string());
                }
                let f = Fail::from(e);
                out.first = Some((f.code().to_string(), format!("{p}: {}", f.msg())));
                out.left = left;
            }
        }
        out
    }
}

impl Tree for LocalFs {
    fn lstat(&self, p: &str) -> Result<Meta, Fail> {
        std::fs::symlink_metadata(p).map(|m| local_meta(&m)).map_err(Fail::from)
    }

    fn stat(&self, p: &str) -> Result<Meta, Fail> {
        std::fs::metadata(p).map(|m| local_meta(&m)).map_err(Fail::from)
    }

    fn list(&self, p: &str) -> Result<Vec<String>, Fail> {
        let mut out = Vec::new();
        for e in std::fs::read_dir(p)? {
            match e?.file_name().into_string() {
                Ok(n) => out.push(n),
                Err(_) => return Err(Fail::Other(ERR_UTF8.into())),
            }
        }
        Ok(out)
    }

    fn list_meta(&self, p: &str) -> Result<Vec<(String, Option<Meta>)>, Fail> {
        let mut out = Vec::new();
        for e in std::fs::read_dir(p)? {
            let e = e?;
            let Ok(n) = e.file_name().into_string() else { return Err(Fail::Other(ERR_UTF8.into())) };
            #[cfg(windows)]
            out.push((n, None));
            #[cfg(not(windows))]
            out.push((n, e.metadata().ok().map(|m| local_meta(&m))));
        }
        Ok(out)
    }

    #[cfg(windows)]
    fn unlink(&self, p: &str) -> Result<(), Fail> {
        use std::os::windows::fs::FileTypeExt;
        let ft = std::fs::symlink_metadata(p)?.file_type();
        if ft.is_symlink_dir() {
            std::fs::remove_dir(p).map_err(Fail::from)
        } else {
            std::fs::remove_file(p).map_err(Fail::from)
        }
    }

    #[cfg(not(windows))]
    fn unlink(&self, p: &str) -> Result<(), Fail> {
        std::fs::remove_file(p).map_err(Fail::from)
    }

    fn rmdir(&self, p: &str) -> Result<(), Fail> {
        std::fs::remove_dir(p).map_err(Fail::from)
    }

    fn readlink(&self, p: &str) -> Result<String, Fail> {
        Ok(std::fs::read_link(p)?.to_string_lossy().into_owned())
    }

    fn bulk(&self) -> bool {
        true
    }

    fn remove_tree(&self, p: &str, c: &TreeCtl) -> TreeOut {
        rmtree::run(p, c)
    }

    fn join(&self, dir: &str, name: &str) -> String {
        std::path::Path::new(dir).join(name).to_string_lossy().into_owned()
    }
}

impl Ops for LocalFs {
    fn copy_file(&self, from: &str, to: &str, o: Opts) -> Result<Written, String> {
        let mut src = std::fs::File::open(from).map_err(|e| e.to_string())?;
        atomic::write_local(std::path::Path::new(to), &mut src, o)
    }

    fn make_dir(&self, p: &str) -> Result<(), Fail> {
        std::fs::create_dir(p).map_err(Fail::from)
    }

    fn write_empty(&self, p: &str) -> Result<Written, String> {
        let o = Opts { mode: WriteMode::Create, allow_direct: false, hash: false };
        atomic::write_local(std::path::Path::new(p), &mut std::io::empty(), o)
    }

    fn rename_raw(&self, from: &str, to: &str) -> Result<(), String> {
        let map = |e: std::io::Error| {
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                atomic::ERR_CONFLICT.to_string()
            } else if is_exdev(&e) {
                ERR_EXDEV.to_string()
            } else {
                e.to_string()
            }
        };
        let to_exists = std::fs::symlink_metadata(to).is_ok();
        if to_exists {
            if self.same_object(from, to) {
                return std::fs::rename(from, to).map_err(map);
            }
            return Err(atomic::ERR_CONFLICT.into());
        }
        if let Some(r) = rename_noreplace(from, to) {
            return r.map_err(map);
        }
        if matches!(self.lstat(from), Ok(m) if m.node == Node::File) {
            match std::fs::hard_link(from, to) {
                Ok(()) => {
                    return std::fs::remove_file(from).map_err(|e| {
                        std::fs::remove_file(to).ok();
                        e.to_string()
                    });
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists || is_exdev(&e) => return Err(map(e)),
                Err(_) => {}
            }
        }
        if std::fs::symlink_metadata(to).is_ok() {
            return Err(atomic::ERR_CONFLICT.into());
        }
        std::fs::rename(from, to).map_err(map)
    }

    fn same_object(&self, a: &str, b: &str) -> bool {
        matches!((file_id(a, false), file_id(b, false)), (Some(x), Some(y)) if x == y)
    }

    fn same_file(&self, a: &str, b: &str) -> bool {
        matches!((file_id(a, true), file_id(b, true)), (Some(x), Some(y)) if x == y)
    }

    fn real(&self, p: &str) -> Option<String> {
        std::fs::canonicalize(p).ok().map(|x| x.to_string_lossy().into_owned())
    }

    fn local(&self) -> bool {
        true
    }
}

pub struct RemoteTree<'a>(pub &'a ssh2::Sftp);

fn remote_meta(st: &ssh2::FileStat) -> Meta {
    let node = match st.file_type() {
        ssh2::FileType::Directory => Node::Dir,
        ssh2::FileType::Symlink => Node::Link,
        ssh2::FileType::RegularFile => Node::File,
        _ => Node::Other,
    };
    Meta { node, size: st.size.unwrap_or(0), mtime: st.mtime.unwrap_or(0), mtime_ns: 0, mode: st.perm.unwrap_or(0) & 0o7777, uid: st.uid }
}

impl Tree for RemoteTree<'_> {
    fn lstat(&self, p: &str) -> Result<Meta, Fail> {
        self.0.lstat(std::path::Path::new(p)).map(|s| remote_meta(&s)).map_err(Fail::from)
    }

    fn stat(&self, p: &str) -> Result<Meta, Fail> {
        self.0.stat(std::path::Path::new(p)).map(|s| remote_meta(&s)).map_err(Fail::from)
    }

    fn list(&self, p: &str) -> Result<Vec<String>, Fail> {
        let l = self.0.readdir(std::path::Path::new(p))?;
        let mut out = Vec::with_capacity(l.len());
        for (path, _) in l {
            let Some(name) = path.file_name() else { continue };
            match name.to_str() {
                Some(n) => out.push(n.to_string()),
                None => return Err(Fail::Other(ERR_UTF8.into())),
            }
        }
        Ok(out)
    }

    fn list_meta(&self, p: &str) -> Result<Vec<(String, Option<Meta>)>, Fail> {
        let l = self.0.readdir(std::path::Path::new(p))?;
        let mut out = Vec::with_capacity(l.len());
        for (path, st) in l {
            let Some(name) = path.file_name() else { continue };
            let Some(n) = name.to_str() else { return Err(Fail::Other(ERR_UTF8.into())) };
            let known = (st.perm.is_some() && st.size.is_some() && st.mtime.is_some()).then(|| remote_meta(&st));
            out.push((n.to_string(), known));
        }
        Ok(out)
    }

    fn unlink(&self, p: &str) -> Result<(), Fail> {
        self.0.unlink(std::path::Path::new(p)).map_err(Fail::from)
    }

    fn rmdir(&self, p: &str) -> Result<(), Fail> {
        self.0.rmdir(std::path::Path::new(p)).map_err(Fail::from)
    }

    fn readlink(&self, p: &str) -> Result<String, Fail> {
        Ok(self.0.readlink(std::path::Path::new(p))?.to_string_lossy().into_owned())
    }
}

impl Ops for RemoteTree<'_> {
    fn copy_file(&self, from: &str, to: &str, o: Opts) -> Result<Written, String> {
        let mut src = self.0.open(std::path::Path::new(from)).map_err(|e| e.to_string())?;
        atomic::write_remote_stream(&crate::ssh::SftpFs(self.0), std::path::Path::new(to), &mut src, o)
    }

    fn make_dir(&self, p: &str) -> Result<(), Fail> {
        self.0.mkdir(std::path::Path::new(p), 0o755).map_err(Fail::from)
    }

    fn write_empty(&self, p: &str) -> Result<Written, String> {
        let o = Opts { mode: WriteMode::Create, allow_direct: false, hash: false };
        atomic::write_remote(&crate::ssh::SftpFs(self.0), std::path::Path::new(p), &mut std::io::Cursor::new(&b""[..]), o)
    }

    fn rename_raw(&self, from: &str, to: &str) -> Result<(), String> {
        self.0
            .rename(std::path::Path::new(from), std::path::Path::new(to), Some(ssh2::RenameFlags::empty()))
            .map_err(|e| e.to_string())
    }

    fn same_object(&self, _: &str, _: &str) -> bool {
        false
    }

    fn same_file(&self, a: &str, b: &str) -> bool {
        matches!((self.real(a), self.real(b)), (Some(x), Some(y)) if x == y)
    }

    fn real(&self, p: &str) -> Option<String> {
        self.0.realpath(std::path::Path::new(p)).ok().map(|x| x.to_string_lossy().into_owned())
    }

    fn local(&self) -> bool {
        false
    }
}

pub const ERR_NO_TYPE: &str = "Сервер не сообщил тип файла — открыть нельзя";
pub const ERR_NOT_REGULAR: &str = "Это не обычный файл — редактирование недоступно";
pub const ERR_TOO_BIG: &str = "Файл слишком большой для редактора (> 4 МБ)";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextRead {
    pub text: String,
    pub lossy: bool,
    pub mtime: Option<u64>,
    pub mtime_ns: u32,
    pub size: Option<u64>,
}

pub fn remote_text_gate(perm: Option<u32>, size: Option<u64>) -> Result<(), String> {
    match perm {
        None => Err(ERR_NO_TYPE.into()),
        Some(p) if p & 0o170000 != 0o100000 => Err(ERR_NOT_REGULAR.into()),
        Some(_) if size.unwrap_or(0) > TEXT_MAX => Err(ERR_TOO_BIG.into()),
        Some(_) => Ok(()),
    }
}

pub fn decode_stamped(buf: Vec<u8>, mtime: Option<u64>, mtime_ns: u32, size: Option<u64>) -> Result<TextRead, String> {
    let len = buf.len() as u64;
    let mut r = decode_text(buf)?;
    if size == Some(len) && mtime.map_or(false, |m| m > 0) {
        r.mtime = mtime;
        r.mtime_ns = mtime_ns;
        r.size = size;
    }
    Ok(r)
}

pub fn decode_text(buf: Vec<u8>) -> Result<TextRead, String> {
    if buf.len() as u64 > TEXT_MAX {
        return Err(ERR_TOO_BIG.into());
    }
    if buf.contains(&0) {
        return Err("Бинарный файл — редактирование недоступно".into());
    }
    Ok(match String::from_utf8(buf) {
        Ok(text) => TextRead { text, lossy: false, mtime: None, mtime_ns: 0, size: None },
        Err(e) => TextRead { text: String::from_utf8_lossy(e.as_bytes()).into_owned(), lossy: true, mtime: None, mtime_ns: 0, size: None },
    })
}

pub fn read_text_local(path: &str) -> Result<TextRead, String> {
    valid_path(true, path)?;
    let not_regular = || ERR_NOT_REGULAR.to_string();
    if !std::fs::metadata(path).map_err(|e| e.to_string())?.is_file() {
        return Err(not_regular());
    }
    let mut o = std::fs::OpenOptions::new();
    o.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.custom_flags(libc::O_NONBLOCK);
    }
    let mut f = o.open(path).map_err(|e| e.to_string())?;
    let meta = f.metadata().map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err(not_regular());
    }
    let size = meta.len();
    if size > TEXT_MAX {
        return Err(ERR_TOO_BIG.into());
    }
    let stamp = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| (d.as_secs(), d.subsec_nanos()));
    let mut buf = Vec::new();
    std::io::Read::read_to_end(&mut std::io::Read::take(&mut f, TEXT_MAX + 1), &mut buf).map_err(|e| e.to_string())?;
    decode_stamped(buf, stamp.map(|s| s.0), stamp.map_or(0, |s| s.1), Some(size))
}

pub fn write_text_local(path: &str, content: &str, allow_direct: bool) -> Result<Written, String> {
    valid_path(true, path)?;
    let o = Opts { mode: WriteMode::Replace, allow_direct, hash: false };
    atomic::write_local(std::path::Path::new(path), &mut content.as_bytes(), o)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};

    #[test]
    fn decode_text_flags_lossy_and_rejects_binary() {
        let r = decode_text(vec![0xff, b'a']).unwrap();
        assert!(r.lossy && r.text.contains('\u{FFFD}'));
        assert!(!decode_text("текст".as_bytes().to_vec()).unwrap().lossy);
        assert!(decode_text(vec![0, 1]).is_err());
    }

    fn no_progress(_: &Progress) {}

    fn tgt(name: &str, ftype: &str) -> Target {
        Target { name: name.into(), ftype: ftype.into(), recursive: true, expect: None, manifest: None }
    }

    #[derive(Default)]
    struct Mem {
        nodes: RefCell<BTreeMap<String, (Node, Option<String>)>>,
        log: RefCell<Vec<String>>,
        deny: Vec<String>,
        break_after: Cell<Option<usize>>,
        swap: RefCell<Option<(String, String, String, usize)>>,
        on_unlink: RefCell<Option<Box<dyn Fn()>>>,
    }

    impl Mem {
        fn add(&self, p: &str, n: Node) {
            self.nodes.borrow_mut().insert(p.into(), (n, None));
        }

        fn link(&self, p: &str, target: &str) {
            self.nodes.borrow_mut().insert(p.into(), (Node::Link, Some(target.into())));
        }

        fn has(&self, p: &str) -> bool {
            self.nodes.borrow().contains_key(p)
        }

        fn mutations(&self) -> usize {
            self.log.borrow().iter().filter(|l| l.starts_with("unlink") || l.starts_with("rmdir")).count()
        }

        fn gate(&self, what: &str, p: &str) -> Result<(), Fail> {
            self.log.borrow_mut().push(format!("{what} {p}"));
            if let Some(n) = self.break_after.get() {
                if self.mutations() > n {
                    return Err(Fail::Transport("connection lost".into()));
                }
            }
            if self.deny.iter().any(|d| d == p) {
                return Err(Fail::Denied("permission denied".into()));
            }
            Ok(())
        }
    }

    impl Tree for Mem {
        fn lstat(&self, p: &str) -> Result<Meta, Fail> {
            self.log.borrow_mut().push(format!("lstat {p}"));
            match self.nodes.borrow().get(p) {
                Some((n, _)) => Ok(Meta { node: *n, size: 1, mtime: 0, mtime_ns: 0, mode: 0o644, uid: None }),
                None => Err(Fail::Missing("no such file".into())),
            }
        }

        fn stat(&self, p: &str) -> Result<Meta, Fail> {
            self.lstat(p)
        }

        fn list(&self, p: &str) -> Result<Vec<String>, Fail> {
            self.log.borrow_mut().push(format!("list {p}"));
            let prefix = format!("{}/", p.trim_end_matches('/'));
            let out: Vec<String> = self
                .nodes
                .borrow()
                .keys()
                .filter(|k| k.starts_with(&prefix) && !k[prefix.len()..].contains('/'))
                .map(|k| k[prefix.len()..].to_string())
                .collect();
            let mut sw = self.swap.borrow_mut();
            if let Some((at, from, to, skip)) = sw.as_mut() {
                if at == p {
                    if *skip > 0 {
                        *skip -= 1;
                    } else {
                        let (from, to) = (from.clone(), to.clone());
                        *sw = None;
                        let prefix = format!("{from}/");
                        self.nodes.borrow_mut().retain(|k, _| !k.starts_with(&prefix));
                        self.nodes.borrow_mut().insert(from, (Node::Link, Some(to)));
                    }
                }
            }
            Ok(out)
        }

        fn unlink(&self, p: &str) -> Result<(), Fail> {
            self.gate("unlink", p)?;
            if let Some(f) = self.on_unlink.borrow().as_ref() {
                f();
            }
            self.nodes.borrow_mut().remove(p);
            Ok(())
        }

        fn rmdir(&self, p: &str) -> Result<(), Fail> {
            self.gate("rmdir", p)?;
            let prefix = format!("{p}/");
            if self.nodes.borrow().keys().any(|k| k.starts_with(&prefix)) {
                return Err(Fail::Other("directory not empty".into()));
            }
            self.nodes.borrow_mut().remove(p);
            Ok(())
        }

        fn readlink(&self, p: &str) -> Result<String, Fail> {
            Ok(self.nodes.borrow().get(p).and_then(|x| x.1.clone()).unwrap_or_default())
        }
    }

    fn flat(name: &str, ftype: &str) -> Target {
        Target { name: name.into(), ftype: ftype.into(), recursive: false, expect: None, manifest: None }
    }

    struct Racy(Mem, Cell<bool>);

    impl Tree for Racy {
        fn lstat(&self, p: &str) -> Result<Meta, Fail> {
            self.0.lstat(p)
        }
        fn stat(&self, p: &str) -> Result<Meta, Fail> {
            self.0.stat(p)
        }
        fn list(&self, p: &str) -> Result<Vec<String>, Fail> {
            if !self.1.replace(true) {
                return Ok(Vec::new());
            }
            self.0.list(p)
        }
        fn unlink(&self, p: &str) -> Result<(), Fail> {
            self.0.unlink(p)
        }
        fn rmdir(&self, p: &str) -> Result<(), Fail> {
            self.0.rmdir(p)
        }
        fn readlink(&self, p: &str) -> Result<String, Fail> {
            self.0.readlink(p)
        }
    }

    #[test]
    fn non_recursive_dir_is_removed_only_when_empty() {
        let m = tree();
        m.add("/e", Node::Dir);
        let r = rm(&m, &[flat("d", "dir"), flat("e", "dir")]).unwrap();
        assert_eq!(r.items[0].status, Status::NotEmpty);
        assert_eq!(r.items[0].left, vec!["/d".to_string()]);
        assert!(m.has("/d/a") && m.has("/d/sub/b") && m.has("/d"));
        assert_eq!(r.items[1].status, Status::Removed);
        assert!(!m.has("/e"));
        assert_eq!(m.mutations(), 1);
    }

    #[test]
    fn non_recursive_dir_filled_after_the_listing_is_not_emptied() {
        let m = tree();
        m.add("/e", Node::Dir);
        let racy = Racy(m, Cell::new(false));
        racy.0.add("/e/late", Node::File);
        let r = remove_all(&racy, false, "/", &[flat("e", "dir")], &AtomicBool::new(false), &no_progress).unwrap();
        assert_eq!(r.items[0].status, Status::NotEmpty);
        assert!(racy.0.has("/e/late") && racy.0.has("/e"));
    }

    #[test]
    fn recursive_flag_still_removes_the_whole_tree() {
        let m = tree();
        let r = rm(&m, &[tgt("d", "dir")]).unwrap();
        assert_eq!(r.items[0].status, Status::Removed);
        assert!(!m.has("/d"));
    }

    #[test]
    fn local_non_recursive_dir_keeps_content() {
        let d = tmp("flat");
        std::fs::create_dir_all(d.join("full")).unwrap();
        std::fs::write(d.join("full/f"), b"x").unwrap();
        std::fs::create_dir_all(d.join("empty")).unwrap();
        let items = [flat("full", "dir"), flat("empty", "dir")];
        let r = remove_all(&LocalFs, true, &s(&d), &items, &AtomicBool::new(false), &no_progress).unwrap();
        assert_eq!(r.items[0].status, Status::NotEmpty);
        assert!(d.join("full/f").exists());
        assert_eq!(r.items[1].status, Status::Removed);
        assert!(!d.join("empty").exists());
        let r = remove_all(&LocalFs, true, &s(&d), &[tgt("full", "dir")], &AtomicBool::new(false), &no_progress).unwrap();
        assert_eq!(r.items[0].status, Status::Removed);
        assert!(!d.join("full").exists());
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn target_without_recursive_flag_defaults_to_non_recursive() {
        let t: Target = serde_json::from_str(r#"{"name":"a","ftype":"dir"}"#).unwrap();
        assert!(!t.recursive);
        assert_eq!(serde_json::to_string(&Status::NotEmpty).unwrap(), "\"not_empty\"");
    }

    #[test]
    fn file_expectation_rejects_special_nodes() {
        assert!(expected_ok("file", Node::File));
        assert!(!expected_ok("file", Node::Other));
        assert!(!expected_ok("file", Node::Dir));
        assert!(!expected_ok("file", Node::Link));
        let m = tree();
        m.add("/pipe", Node::Other);
        let r = rm(&m, &[tgt("pipe", "file")]).unwrap();
        assert_eq!(r.items[0].status, Status::Changed);
        assert_eq!(r.items[0].code.as_deref(), Some("CHANGED"));
        assert!(m.has("/pipe"));
    }

    #[test]
    fn remote_text_gate_names_the_missing_type() {
        assert_eq!(remote_text_gate(None, Some(1)).unwrap_err(), ERR_NO_TYPE);
        assert_eq!(remote_text_gate(Some(0o040755), Some(1)).unwrap_err(), ERR_NOT_REGULAR);
        assert_eq!(remote_text_gate(Some(0o100644), Some(TEXT_MAX + 1)).unwrap_err(), ERR_TOO_BIG);
        assert!(remote_text_gate(Some(0o100644), None).is_ok());
    }

    #[test]
    fn stamp_is_dropped_when_it_cannot_be_trusted() {
        let ok = decode_stamped(b"abc".to_vec(), Some(100), 5, Some(3)).unwrap();
        assert_eq!((ok.mtime, ok.mtime_ns, ok.size), (Some(100), 5, Some(3)));
        assert_eq!(decode_stamped(b"abc".to_vec(), Some(100), 5, Some(4)).unwrap().mtime, None);
        assert_eq!(decode_stamped(b"abc".to_vec(), None, 0, Some(3)).unwrap().size, None);
        assert_eq!(decode_stamped(b"abc".to_vec(), Some(0), 0, Some(3)).unwrap().mtime, None);
        assert_eq!(decode_stamped(b"abc".to_vec(), Some(7), 0, None).unwrap().mtime, None);
    }

    #[test]
    #[cfg(unix)]
    fn local_read_stamps_the_opened_file_and_stat_follow_sees_the_link_target() {
        let d = tmp("stamp");
        std::fs::write(d.join("real.txt"), "12345").unwrap();
        let p = s(&d.join("real.txt"));
        let want = std::fs::metadata(&p).unwrap().modified().unwrap().duration_since(std::time::UNIX_EPOCH).unwrap();
        let r = read_text_local(&p).unwrap();
        assert_eq!((r.mtime, r.mtime_ns, r.size), (Some(want.as_secs()), want.subsec_nanos(), Some(5)));
        std::os::unix::fs::symlink("real.txt", d.join("l.txt")).unwrap();
        let l = s(&d.join("l.txt"));
        let owner = |_: Option<u32>| String::new();
        let lr = read_text_local(&l).unwrap();
        assert_eq!((lr.mtime, lr.mtime_ns, lr.size), (r.mtime, r.mtime_ns, r.size));
        let follow = stat_path(&LocalFs, true, &l, true, &owner).unwrap();
        assert_eq!((follow.ftype, follow.size, follow.mtime, follow.mtime_ns), (Node::File, 5, want.as_secs(), want.subsec_nanos()));
        let plain = stat_path(&LocalFs, true, &l, false, &owner).unwrap();
        assert_eq!(plain.ftype, Node::Link);
        std::fs::remove_file(d.join("real.txt")).unwrap();
        assert_eq!(stat_path(&LocalFs, true, &l, true, &owner).unwrap().error.as_deref(), Some(ERR_NOT_FOUND));
        assert_eq!(stat_path(&LocalFs, true, &l, false, &owner).unwrap().ftype, Node::Link);
        std::fs::remove_dir_all(&d).ok();
    }

    fn tree() -> Mem {
        let m = Mem::default();
        m.add("/d", Node::Dir);
        m.add("/d/a", Node::File);
        m.add("/d/sub", Node::Dir);
        m.add("/d/sub/b", Node::File);
        m.add("/d/sub/c", Node::File);
        m
    }

    fn rm(m: &Mem, items: &[Target]) -> Result<RemoveReport, String> {
        remove_all(m, false, "/", items, &AtomicBool::new(false), &no_progress)
    }

    #[test]
    fn names_and_dirs_are_checked_before_any_action() {
        for bad in ["", ".", "..", "a/b", "a\0b", &"x".repeat(256)] {
            assert_eq!(valid_name(false, bad).unwrap_err(), ERR_PATH, "{bad:?}");
        }
        for ok in ["a", "файл (копия).txt", "..a", "a b", "-x"] {
            assert!(valid_name(false, ok).is_ok(), "{ok}");
        }
        for bad in ["", "rel/x", "/a/../b", "/a/./b", "/a//b", "/a\0"] {
            assert_eq!(valid_dir(false, bad).unwrap_err(), ERR_PATH, "{bad:?}");
        }
        for ok in ["/", "/a", "/a/", "/var/log/nginx", "/отчёт май"] {
            assert!(valid_dir(false, ok).is_ok(), "{ok}");
        }
        let m = tree();
        for (dir, items) in [
            ("/", vec![]),
            ("/", vec![tgt("..", "dir")]),
            ("/", vec![tgt("", "dir")]),
            ("/d/..", vec![tgt("a", "file")]),
            ("d", vec![tgt("a", "file")]),
            ("/", vec![tgt("d", "dir"), tgt("d", "dir")]),
            ("/", vec![tgt("d", "weird")]),
            ("/d", vec![tgt("a/../../d", "dir")]),
        ] {
            assert_eq!(remove_all(&m, false, dir, &items, &AtomicBool::new(false), &no_progress).unwrap_err(), ERR_PATH);
        }
        assert!(m.log.borrow().is_empty());
    }

    #[test]
    fn removes_a_tree_bottom_up_and_reports_each_object() {
        let m = tree();
        let r = rm(&m, &[tgt("d", "dir")]).unwrap();
        assert_eq!(r.items[0].status, Status::Removed);
        assert_eq!(r.removed, 5);
        assert!(m.nodes.borrow().is_empty());
        let log = m.log.borrow();
        let pos = |s: &str| log.iter().position(|l| l == s).unwrap();
        assert!(pos("unlink /d/sub/b") < pos("rmdir /d/sub") && pos("rmdir /d/sub") < pos("rmdir /d"));
    }

    #[test]
    fn symlink_is_unlinked_and_never_followed() {
        let m = tree();
        m.add("/out", Node::Dir);
        m.add("/out/precious", Node::File);
        m.link("/d/ln", "/out");
        let r = rm(&m, &[tgt("d", "dir")]).unwrap();
        assert_eq!(r.items[0].status, Status::Removed);
        assert!(m.has("/out/precious") && m.has("/out"));
        assert!(!m.log.borrow().iter().any(|l| l.starts_with("list /out") || l.starts_with("list /d/ln")));
        m.link("/lnk", "/out");
        let r = rm(&m, &[tgt("lnk", "link")]).unwrap();
        assert_eq!(r.items[0].status, Status::Removed);
        assert!(m.has("/out/precious"));
    }

    #[test]
    fn entry_swapped_for_a_link_after_listing_is_not_descended() {
        let m = tree();
        m.add("/out", Node::Dir);
        m.add("/out/precious", Node::File);
        *m.swap.borrow_mut() = Some(("/d".into(), "/d/sub".into(), "/out".into(), 1));
        let r = rm(&m, &[tgt("d", "dir")]).unwrap();
        assert_eq!(r.items[0].status, Status::Removed);
        assert!(m.has("/out/precious"));
        assert!(!m.has("/d"));
    }

    #[test]
    fn type_mismatch_is_changed_and_nothing_is_touched() {
        let m = tree();
        m.link("/lnk", "/d");
        for (name, ftype) in [("lnk", "dir"), ("d", "file"), ("d", "link")] {
            let r = rm(&m, &[tgt(name, ftype)]).unwrap();
            assert_eq!(r.items[0].status, Status::Changed, "{name} {ftype}");
        }
        assert_eq!(m.mutations(), 0);
        assert_eq!(m.nodes.borrow().len(), 6);
    }

    #[test]
    fn missing_object_is_reported_not_removed() {
        let m = tree();
        let r = rm(&m, &[tgt("nope", "file"), tgt("d", "dir")]).unwrap();
        assert_eq!(r.items[0].status, Status::Missing);
        assert_eq!(r.items[1].status, Status::Removed);
    }

    #[test]
    fn denied_child_gives_partial_with_remaining_list_and_other_siblings_go_on() {
        let mut m = tree();
        m.deny = vec!["/d/sub/b".into()];
        let r = rm(&m, &[tgt("d", "dir")]).unwrap();
        let it = &r.items[0];
        assert_eq!(it.status, Status::Partial);
        assert_eq!(it.code.as_deref(), Some("DENIED"));
        assert_eq!(it.left, vec!["/d/sub/b".to_string(), "/d/sub".to_string(), "/d".to_string()]);
        assert!(!m.has("/d/a") && !m.has("/d/sub/c"));
        assert!(m.has("/d/sub/b") && m.has("/d/sub") && m.has("/d"));
        assert!(!r.unknown);
    }

    #[test]
    fn denied_top_level_with_nothing_removed_is_failed() {
        let mut m = tree();
        m.deny = vec!["/d/a".into()];
        m.add("/solo", Node::File);
        m.deny.push("/solo".into());
        let r = rm(&m, &[tgt("solo", "file")]).unwrap();
        assert_eq!(r.items[0].status, Status::Failed);
        assert_eq!(r.items[0].left, vec!["/solo".to_string()]);
    }

    #[test]
    fn transport_error_is_unknown_stops_everything_and_never_retries() {
        let m = tree();
        m.add("/e", Node::File);
        m.add("/f", Node::File);
        m.break_after.set(Some(2));
        let r = rm(&m, &[tgt("d", "dir"), tgt("e", "file"), tgt("f", "file")]).unwrap();
        assert_eq!(r.items[0].status, Status::Unknown);
        assert_eq!(r.items[1].status, Status::NotStarted);
        assert_eq!(r.items[2].status, Status::NotStarted);
        assert!(r.unknown);
        assert!(m.has("/e") && m.has("/f"));
        let attempts = m.log.borrow().iter().filter(|l| l.starts_with("unlink") || l.starts_with("rmdir")).count();
        assert_eq!(attempts, 3);
    }

    #[test]
    fn cancel_between_objects_stops_the_queue() {
        let m = tree();
        m.add("/e", Node::File);
        m.add("/f", Node::File);
        let flag = AtomicBool::new(false);
        let stop = |p: &Progress| {
            if p.name == "e" {
                flag.store(true, Ordering::SeqCst);
            }
        };
        let r = remove_all(&m, false, "/", &[tgt("d", "dir"), tgt("e", "file"), tgt("f", "file")], &flag, &stop).unwrap();
        assert!(r.cancelled);
        assert_eq!(r.items[0].status, Status::Removed);
        assert_eq!(r.items[1].status, Status::Removed);
        assert_eq!(r.items[2].status, Status::Cancelled);
        assert!(m.has("/f"));
    }

    #[test]
    fn cancel_inside_a_tree_is_partial_and_lists_the_rest() {
        let m = Mem::default();
        m.add("/w", Node::Dir);
        for i in 0..45 {
            m.add(&format!("/w/f{i:02}"), Node::File);
        }
        let flag = AtomicBool::new(false);
        let stop = |_: &Progress| flag.store(true, Ordering::SeqCst);
        let r = remove_all(&m, false, "/", &[tgt("w", "dir")], &flag, &stop).unwrap();
        let it = &r.items[0];
        assert!(r.cancelled);
        assert_eq!(it.status, Status::Partial);
        assert_eq!(it.code.as_deref(), Some("CANCELLED"));
        assert_eq!(it.removed, 20);
        assert_eq!(it.left.len(), 26);
        assert!(it.left.contains(&"/w".to_string()) && m.has("/w") && m.has("/w/f44"));
    }

    #[test]
    fn cancel_before_start_sends_nothing() {
        let m = tree();
        let flag = AtomicBool::new(true);
        let r = remove_all(&m, false, "/", &[tgt("d", "dir")], &flag, &no_progress).unwrap();
        assert_eq!(r.items[0].status, Status::Cancelled);
        assert_eq!(m.mutations(), 0);
    }

    #[test]
    fn size_and_depth_limits_are_refused_before_the_first_deletion() {
        let m = Mem::default();
        m.add("/big", Node::Dir);
        for i in 0..MAX_OBJECTS {
            m.add(&format!("/big/f{i}"), Node::File);
        }
        assert_eq!(rm(&m, &[tgt("big", "dir")]).unwrap_err(), ERR_TOO_MANY);
        assert_eq!(m.mutations(), 0);
        let m = Mem::default();
        let mut p = String::new();
        for i in 0..(MAX_DEPTH + 3) {
            p.push_str(&format!("/n{i}"));
            m.add(&p, Node::Dir);
        }
        assert_eq!(rm(&m, &[tgt("n0", "dir")]).unwrap_err(), ERR_TOO_DEEP);
        assert_eq!(m.mutations(), 0);
    }

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("nimbus-fsops-{}-{}", name, std::process::id()));
        std::fs::remove_dir_all(&d).ok();
        std::fs::create_dir_all(&d).unwrap();
        std::fs::canonicalize(&d).unwrap()
    }

    fn s(p: &Path) -> String {
        p.to_string_lossy().into_owned()
    }

    fn case_insensitive(d: &Path) -> bool {
        std::fs::write(d.join("CaseProbe"), b"").unwrap();
        let same = d.join("caseprobe").exists();
        std::fs::remove_file(d.join("CaseProbe")).ok();
        same
    }

    #[test]
    fn local_remove_keeps_symlink_target_and_removes_the_link() {
        let d = tmp("rm-link");
        let outside = tmp("rm-link-out");
        std::fs::write(outside.join("keep.txt"), b"keep").unwrap();
        std::fs::create_dir_all(d.join("tree/inner")).unwrap();
        std::fs::write(d.join("tree/inner/f"), b"x").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, d.join("tree/dirlink")).unwrap();
            std::os::unix::fs::symlink(outside.join("keep.txt"), d.join("tree/filelink")).unwrap();
        }
        let items = [tgt("tree", "dir")];
        let r = remove_all(&LocalFs, true, &s(&d), &items, &AtomicBool::new(false), &no_progress).unwrap();
        assert_eq!(r.items[0].status, Status::Removed);
        assert!(!d.join("tree").exists());
        assert_eq!(std::fs::read(outside.join("keep.txt")).unwrap(), b"keep");
        std::fs::remove_dir_all(&d).ok();
        std::fs::remove_dir_all(&outside).ok();
    }

    #[cfg(unix)]
    #[test]
    fn local_remove_without_rights_is_partial_with_the_left_list() {
        use std::os::unix::fs::PermissionsExt;
        let d = tmp("rm-denied");
        std::fs::create_dir_all(d.join("t/locked")).unwrap();
        std::fs::write(d.join("t/free.txt"), b"x").unwrap();
        std::fs::write(d.join("t/locked/stuck.txt"), b"x").unwrap();
        std::fs::set_permissions(d.join("t/locked"), std::fs::Permissions::from_mode(0o555)).unwrap();
        let probe = d.join("t/locked/probe");
        let denied_for_us = std::fs::write(&probe, b"").is_err();
        std::fs::remove_file(&probe).ok();
        let items = [tgt("t", "dir")];
        let r = remove_all(&LocalFs, true, &s(&d), &items, &AtomicBool::new(false), &no_progress).unwrap();
        std::fs::set_permissions(d.join("t/locked"), std::fs::Permissions::from_mode(0o755)).ok();
        if !denied_for_us {
            assert_eq!(r.items[0].status, Status::Removed);
        } else {
            assert_eq!(r.items[0].status, Status::Partial);
            assert!(r.items[0].left.iter().any(|l| l.ends_with("stuck.txt")));
            assert!(!d.join("t/free.txt").exists());
        }
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn local_make_dir_and_create_file_are_exclusive() {
        let d = tmp("mk");
        let ds = s(&d);
        make_dir(&LocalFs, &ds, "новая папка").unwrap();
        assert_eq!(make_dir(&LocalFs, &ds, "новая папка").unwrap_err(), "CONFLICT");
        create_file(&LocalFs, &ds, "a b.txt").unwrap();
        assert_eq!(create_file(&LocalFs, &ds, "a b.txt").unwrap_err(), "CONFLICT");
        assert_eq!(make_dir(&LocalFs, &ds, "a b.txt").unwrap_err(), "CONFLICT");
        assert_eq!(std::fs::read(d.join("a b.txt")).unwrap(), b"");
        for bad in ["", ".", "..", "x/y"] {
            assert_eq!(make_dir(&LocalFs, &ds, bad).unwrap_err(), ERR_PATH);
            assert_eq!(create_file(&LocalFs, &ds, bad).unwrap_err(), ERR_PATH);
        }
        assert_eq!(make_dir(&LocalFs, "relative", "x").unwrap_err(), ERR_PATH);
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn local_move_never_replaces_and_refuses_into_itself() {
        let d = tmp("mv");
        let ds = s(&d);
        std::fs::write(d.join("a.txt"), b"A").unwrap();
        std::fs::write(d.join("b.txt"), b"B").unwrap();
        std::fs::create_dir_all(d.join("dir/sub")).unwrap();
        std::fs::create_dir_all(d.join("other")).unwrap();
        assert_eq!(move_item(&LocalFs, &ds, "a.txt", &ds, "b.txt").unwrap_err(), "CONFLICT");
        assert_eq!(std::fs::read(d.join("a.txt")).unwrap(), b"A");
        assert_eq!(std::fs::read(d.join("b.txt")).unwrap(), b"B");
        assert_eq!(move_item(&LocalFs, &ds, "a.txt", &ds, "a.txt").unwrap_err(), "CONFLICT");
        move_item(&LocalFs, &ds, "a.txt", &ds, "c.txt").unwrap();
        assert!(!d.join("a.txt").exists() && d.join("c.txt").exists());
        assert_eq!(move_item(&LocalFs, &ds, "dir", &s(&d.join("dir")), "dir").unwrap_err(), ERR_INSIDE);
        assert_eq!(move_item(&LocalFs, &ds, "dir", &s(&d.join("dir/sub")), "x").unwrap_err(), ERR_INSIDE);
        move_item(&LocalFs, &ds, "dir", &s(&d.join("other")), "dir").unwrap();
        assert!(d.join("other/dir/sub").is_dir());
        assert_eq!(move_item(&LocalFs, &ds, "ghost", &ds, "z").unwrap_err(), ERR_NOT_FOUND);
        std::fs::create_dir_all(d.join("e1")).unwrap();
        std::fs::create_dir_all(d.join("e2")).unwrap();
        assert_eq!(move_item(&LocalFs, &ds, "e1", &ds, "e2").unwrap_err(), "CONFLICT");
        assert!(d.join("e1").is_dir() && d.join("e2").is_dir());
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn local_copy_uses_atomic_writes_skips_links_and_refuses_self_copy() {
        let d = tmp("cp");
        let ds = s(&d);
        std::fs::write(d.join("отчёт за май (копия).txt"), "данные").unwrap();
        std::fs::create_dir_all(d.join("src/inner")).unwrap();
        std::fs::write(d.join("src/one"), b"1").unwrap();
        std::fs::write(d.join("src/inner/two"), b"2").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(d.join("src/one"), d.join("src/ln")).unwrap();
        let create = Opts { mode: WriteMode::Create, allow_direct: false, hash: false };
        let flag = AtomicBool::new(false);
        let r = copy_item(&LocalFs, &ds, "src", &ds, "dst", create, &flag, &no_progress).unwrap();
        assert_eq!(r.count, 2);
        #[cfg(unix)]
        assert_eq!(r.skipped.len(), 1);
        assert_eq!(std::fs::read(d.join("dst/inner/two")).unwrap(), b"2");
        assert!(!d.join("dst/ln").exists());
        assert_eq!(copy_item(&LocalFs, &ds, "src", &ds, "dst", create, &flag, &no_progress).unwrap_err(), "CONFLICT");
        assert_eq!(copy_item(&LocalFs, &ds, "src", &s(&d.join("src")), "x", create, &flag, &no_progress).unwrap_err(), ERR_INSIDE);
        assert_eq!(copy_item(&LocalFs, &ds, "src", &s(&d.join("src/inner")), "x", create, &flag, &no_progress).unwrap_err(), ERR_INSIDE);
        let name = "отчёт за май (копия).txt";
        copy_item(&LocalFs, &ds, name, &ds, "копия 2.txt", create, &flag, &no_progress).unwrap();
        assert_eq!(std::fs::read(d.join("копия 2.txt")).unwrap(), "данные".as_bytes());
        assert_eq!(copy_item(&LocalFs, &ds, name, &ds, "копия 2.txt", create, &flag, &no_progress).unwrap_err(), "CONFLICT");
        let replace = Opts { mode: WriteMode::Replace, allow_direct: false, hash: false };
        assert_eq!(copy_item(&LocalFs, &ds, name, &ds, name, replace, &flag, &no_progress).unwrap_err(), "CONFLICT");
        assert_eq!(std::fs::read(d.join(name)).unwrap(), "данные".as_bytes());
        let leftovers: Vec<_> = std::fs::read_dir(&d).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().ends_with(".part")).collect();
        assert!(leftovers.is_empty());
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn local_copy_cancel_reports_progress_so_far() {
        let d = tmp("cp-cancel");
        let ds = s(&d);
        std::fs::create_dir_all(d.join("src")).unwrap();
        for i in 0..5 {
            std::fs::write(d.join(format!("src/f{i}")), b"x").unwrap();
        }
        let flag = AtomicBool::new(false);
        let create = Opts { mode: WriteMode::Create, allow_direct: false, hash: false };
        let stop = |_: &Progress| flag.store(true, Ordering::SeqCst);
        let e = copy_item(&LocalFs, &ds, "src", &ds, "dst", create, &flag, &stop).unwrap_err();
        assert!(e.starts_with("CANCELLED\t(уже записано файлов: 1"), "{e}");
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn local_text_roundtrip_and_limits() {
        let d = tmp("txt");
        let p = s(&d.join("t файл.txt"));
        write_text_local(&p, "первая\nстрока", false).unwrap();
        assert_eq!(read_text_local(&p).unwrap().text, "первая\nстрока");
        write_text_local(&p, "вторая", false).unwrap();
        assert_eq!(read_text_local(&p).unwrap().text, "вторая");
        std::fs::write(d.join("bin"), [1u8, 0, 2]).unwrap();
        assert!(read_text_local(&s(&d.join("bin"))).is_err());
        assert_eq!(read_text_local("rel.txt").unwrap_err(), ERR_PATH);
        assert_eq!(write_text_local("/a/../b", "x", false).unwrap_err(), ERR_PATH);
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn stat_reports_link_target_and_children() {
        let d = tmp("stat");
        std::fs::create_dir_all(d.join("dir")).unwrap();
        std::fs::write(d.join("dir/f"), b"abc").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("dir", d.join("ln")).unwrap();
        let owner = |u: Option<u32>| u.map(|x| x.to_string()).unwrap_or_default();
        let list = inspect(&LocalFs, true, &s(&d), &["dir".into(), "ln".into(), "ghost".into()], &owner).unwrap();
        assert_eq!(list[0].ftype, Node::Dir);
        assert_eq!(list[0].children, Some(1));
        #[cfg(unix)]
        {
            assert_eq!(list[1].ftype, Node::Link);
            assert_eq!(list[1].target.as_deref(), Some("dir"));
        }
        assert_eq!(list[2].error.as_deref(), Some(ERR_NOT_FOUND));
        assert_eq!(stat_path(&LocalFs, true, &s(&d.join("dir/f")), false, &owner).unwrap().size, 3);
        assert_eq!(inspect(&LocalFs, true, &s(&d), &["..".into()], &owner).unwrap_err(), ERR_PATH);
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn op_registry_rejects_duplicates_and_cancels_by_id() {
        let (flag, guard) = begin("op-test-1").unwrap();
        assert_eq!(begin("op-test-1").err().as_deref(), Some(ERR_BUSY));
        assert!(!flag.load(Ordering::SeqCst));
        assert!(cancel("op-test-1"));
        assert!(flag.load(Ordering::SeqCst));
        drop(guard);
        assert!(!cancel("op-test-1"));
        assert!(begin("op-test-1").is_ok());
        assert_eq!(begin("").err().as_deref(), Some(ERR_PATH));
    }

    #[cfg(unix)]
    #[test]
    fn case_only_rename_needs_the_same_object_not_a_link_with_that_name() {
        let d = tmp("case");
        if case_insensitive(&d) {
            eprintln!("SKIP: case-insensitive file system");
            std::fs::remove_dir_all(&d).ok();
            return;
        }
        let ds = s(&d);
        std::fs::write(d.join("data"), b"DATA").unwrap();
        std::os::unix::fs::symlink("data", d.join("Data")).unwrap();
        assert_eq!(move_item(&LocalFs, &ds, "Data", &ds, "data").unwrap_err(), "CONFLICT");
        assert_eq!(std::fs::read(d.join("data")).unwrap(), b"DATA");
        assert!(std::fs::symlink_metadata(d.join("Data")).unwrap().file_type().is_symlink());
        std::fs::write(d.join("other"), b"O").unwrap();
        assert_eq!(move_item(&LocalFs, &ds, "other", &ds, "Other").map(|_| ()), Ok(()));
        std::fs::remove_dir_all(&d).ok();
    }

    #[cfg(unix)]
    #[test]
    fn local_copy_never_writes_through_links_or_onto_the_same_file() {
        let d = tmp("cp-same");
        let ds = s(&d);
        let replace = Opts { mode: WriteMode::Replace, allow_direct: false, hash: false };
        let flag = AtomicBool::new(false);
        std::fs::write(d.join("a"), b"payload").unwrap();
        std::fs::hard_link(d.join("a"), d.join("b")).unwrap();
        assert_eq!(copy_item(&LocalFs, &ds, "a", &ds, "b", replace, &flag, &no_progress).unwrap_err(), ERR_SAME);
        assert_eq!(std::fs::read(d.join("a")).unwrap(), b"payload");
        assert_eq!(std::fs::read(d.join("b")).unwrap(), b"payload");
        std::fs::write(d.join("real"), b"real").unwrap();
        std::os::unix::fs::symlink("real", d.join("lnk")).unwrap();
        assert_eq!(copy_item(&LocalFs, &ds, "a", &ds, "lnk", replace, &flag, &no_progress).unwrap_err(), "CONFLICT");
        assert_eq!(std::fs::read(d.join("real")).unwrap(), b"real");
        std::fs::create_dir_all(d.join("dir/in")).unwrap();
        std::os::unix::fs::symlink(d.join("dir"), d.join("alias")).unwrap();
        let create = Opts { mode: WriteMode::Create, allow_direct: false, hash: false };
        assert_eq!(copy_item(&LocalFs, &ds, "dir", &s(&d.join("alias")), "x", create, &flag, &no_progress).unwrap_err(), ERR_INSIDE);
        assert_eq!(copy_item(&LocalFs, &ds, "dir", &s(&d.join("alias/in")), "x", create, &flag, &no_progress).unwrap_err(), ERR_INSIDE);
        assert_eq!(move_item(&LocalFs, &ds, "dir", &s(&d.join("alias")), "x").unwrap_err(), ERR_INSIDE);
        assert!(!d.join("dir/x").exists());
        std::fs::remove_dir_all(&d).ok();
    }

    #[cfg(unix)]
    #[test]
    fn local_copy_replace_onto_the_same_directory_is_refused() {
        let d = tmp("cp-samedir");
        let ds = s(&d);
        std::fs::create_dir_all(d.join("dir")).unwrap();
        std::fs::write(d.join("dir/f"), b"1").unwrap();
        std::os::unix::fs::symlink(d.join("dir"), d.join("alias")).unwrap();
        let replace = Opts { mode: WriteMode::Replace, allow_direct: false, hash: false };
        let flag = AtomicBool::new(false);
        let e = copy_item(&LocalFs, &ds, "dir", &ds, "alias", replace, &flag, &no_progress).unwrap_err();
        assert!(e.starts_with("CONFLICT") || e.starts_with(ERR_SAME), "{e}");
        assert_eq!(std::fs::read(d.join("dir/f")).unwrap(), b"1");
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn directory_swapped_for_a_link_during_listing_is_not_deleted_through() {
        let m = tree();
        m.add("/out", Node::Dir);
        m.add("/out/precious", Node::File);
        *m.swap.borrow_mut() = Some(("/d".into(), "/d".into(), "/out".into(), 1));
        let r = rm(&m, &[tgt("d", "dir")]).unwrap();
        assert_eq!(r.items[0].status, Status::Failed);
        assert_eq!(r.items[0].code.as_deref(), Some("CHANGED"));
        assert!(m.has("/out/precious") && m.has("/out"));
        assert_eq!(m.mutations(), 0);
    }

    #[test]
    fn nondir_expectation_accepts_links_and_files_but_not_folders() {
        let m = tree();
        m.link("/lnk", "/d");
        let r = rm(&m, &[tgt("lnk", "nondir"), tgt("d", "nondir")]).unwrap();
        assert_eq!(r.items[0].status, Status::Removed);
        assert_eq!(r.items[1].status, Status::Changed);
        assert!(m.has("/d/a"));
    }

    #[test]
    fn windows_names_are_checked_strictly_and_remote_rejects_backslash() {
        for bad in ["con", "NUL.txt", "com1", "Lpt9.log", "a.", "a ", "a:b", "a|b", "a?b", "x\\y", "q\u{1}"] {
            assert!(valid_name_for(true, true, bad).is_err(), "{bad}");
        }
        for ok in ["console", "com10", "файл (копия).txt", "a.b", "nul-x", "lpt"] {
            assert!(valid_name_for(true, true, ok).is_ok(), "{ok}");
        }
        assert!(valid_name_for(true, false, "con").is_ok());
        assert!(valid_name_for(true, false, "back\\slash").is_ok());
        assert_eq!(valid_name_for(false, false, "back\\slash").unwrap_err(), "PATH_INVALID\tbackslash");
        assert!(valid_name_for(false, true, "con").is_ok());
        assert_eq!(valid_name_for(false, false, "bad\u{FFFD}name").unwrap_err(), ERR_UTF8);
        assert_eq!(rm(&tree(), &[tgt("d\u{FFFD}", "dir")]).unwrap_err(), ERR_UTF8);
    }

    #[cfg(unix)]
    #[test]
    fn non_utf8_names_are_an_explicit_failure_and_bulk_removal_still_works() {
        use std::os::unix::ffi::OsStrExt;
        let d = tmp("utf8");
        let ds = s(&d);
        std::fs::create_dir_all(d.join("t")).unwrap();
        if std::fs::write(d.join("t").join(std::ffi::OsStr::from_bytes(b"bad\xff")), b"x").is_err() {
            eprintln!("SKIP: file system refuses non-UTF-8 names");
            std::fs::remove_dir_all(&d).ok();
            return;
        }
        std::fs::write(d.join("t/good"), b"y").unwrap();
        assert_eq!(LocalFs.list(&s(&d.join("t"))).unwrap_err(), Fail::Other(ERR_UTF8.into()));
        let create = Opts { mode: WriteMode::Create, allow_direct: false, hash: false };
        let e = copy_item(&LocalFs, &ds, "t", &ds, "t2", create, &AtomicBool::new(false), &no_progress).unwrap_err();
        assert!(e.contains(ERR_UTF8), "{e}");
        assert!(!d.join("t2").exists());
        let r = remove_all(&LocalFs, true, &ds, &[tgt("t", "dir")], &AtomicBool::new(false), &no_progress).unwrap();
        assert_eq!(r.items[0].status, Status::Removed);
        assert!(!d.join("t").exists());
        std::fs::remove_dir_all(&d).ok();
    }

    #[cfg(unix)]
    #[test]
    fn read_text_refuses_fifos_without_blocking_and_follows_links_to_files() {
        let d = tmp("fifo");
        let fifo = d.join("pipe");
        let st = std::process::Command::new("mkfifo").arg(&fifo).status().unwrap();
        assert!(st.success());
        assert!(read_text_local(&s(&fifo)).unwrap_err().contains("не обычный файл"));
        assert!(read_text_local("/dev/null").is_err());
        std::fs::write(d.join("f.txt"), "текст").unwrap();
        std::os::unix::fs::symlink("f.txt", d.join("l.txt")).unwrap();
        assert_eq!(read_text_local(&s(&d.join("l.txt"))).unwrap().text, "текст");
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn local_bulk_removal_counts_every_object() {
        let d = tmp("bulk");
        std::fs::create_dir_all(d.join("t/a/b")).unwrap();
        std::fs::write(d.join("t/a/b/f"), b"1").unwrap();
        std::fs::write(d.join("t/g"), b"1").unwrap();
        let r = remove_all(&LocalFs, true, &s(&d), &[tgt("t", "dir")], &AtomicBool::new(false), &no_progress).unwrap();
        assert_eq!((r.removed, r.items[0].removed), (5, 5));
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn windows_reserved_names_include_console_and_superscript_devices() {
        for n in ["CONIN$", "conout$", "COM0", "lpt0", "COM\u{b9}", "COM\u{b2}.txt", "LPT\u{b3}", "nul.log", "com1.txt"] {
            assert_eq!(valid_name_for(true, true, n).unwrap_err(), "PATH_INVALID\treserved", "{n}");
        }
        assert!(valid_name_for(true, true, "COM10").is_ok());
        assert!(valid_name_for(true, false, "CONIN$").is_ok());
    }

    #[test]
    fn verbatim_paths_follow_the_std_convention() {
        assert_eq!(verbatim_path("C:\\Users\\me\\a.txt"), "\\\\?\\C:\\Users\\me\\a.txt");
        assert_eq!(verbatim_path("C:/Users/me/a.txt"), "\\\\?\\C:\\Users\\me\\a.txt");
        assert_eq!(verbatim_path("\\\\server\\share\\dir\\a.txt"), "\\\\?\\UNC\\server\\share\\dir\\a.txt");
        assert_eq!(verbatim_path("\\\\?\\C:\\a"), "\\\\?\\C:\\a");
        assert_eq!(verbatim_path("\\\\?\\UNC\\s\\h\\a"), "\\\\?\\UNC\\s\\h\\a");
    }

    #[cfg(windows)]
    #[test]
    fn local_remove_is_cancelled_between_top_level_objects() {
        let d = tmp("rm-cancel-win");
        for n in ["a", "b", "c"] {
            std::fs::create_dir_all(d.join(n)).unwrap();
            std::fs::write(d.join(n).join("f"), b"x").unwrap();
        }
        let flag = AtomicBool::new(false);
        let stop = |_: &Progress| flag.store(true, Ordering::SeqCst);
        let items = [tgt("a", "dir"), tgt("b", "dir"), tgt("c", "dir")];
        let r = remove_all(&LocalFs, true, &s(&d), &items, &flag, &stop).unwrap();
        assert!(r.cancelled);
        assert_eq!(r.items[0].status, Status::Removed);
        assert_ne!(r.items[1].status, Status::Removed);
        assert_ne!(r.items[2].status, Status::Removed);
        assert!(d.join("c").is_dir());
        std::fs::remove_dir_all(&d).ok();
    }

    #[cfg(unix)]
    #[test]
    fn local_remove_is_cancelled_in_the_middle_of_the_tree() {
        let d = tmp("rm-cancel");
        for i in 0..5 {
            std::fs::create_dir_all(d.join(format!("t/d{i}"))).unwrap();
            for j in 0..30 {
                std::fs::write(d.join(format!("t/d{i}/f{j}")), b"x").unwrap();
            }
        }
        let flag = AtomicBool::new(false);
        let stop = |p: &Progress| {
            if p.done >= 20 {
                flag.store(true, Ordering::SeqCst);
            }
        };
        let r = remove_all(&LocalFs, true, &s(&d), &[tgt("t", "dir")], &flag, &stop).unwrap();
        assert!(r.cancelled);
        assert_eq!(r.items[0].status, Status::Partial);
        assert_eq!(r.items[0].code.as_deref(), Some(ERR_CANCELLED));
        assert!(r.items[0].removed >= 20 && r.items[0].removed < 155);
        assert!(!r.items[0].left.is_empty());
        assert!(d.join("t").is_dir());
        let on_disk = walk_count(&d.join("t"));
        assert!(on_disk > 0);
        for l in &r.items[0].left {
            assert!(Path::new(l).exists(), "{l}");
        }
        std::fs::remove_dir_all(&d).ok();
    }

    fn walk_count(p: &Path) -> usize {
        std::fs::read_dir(p)
            .map(|rd| rd.flatten().map(|e| 1 + if e.path().is_dir() { walk_count(&e.path()) } else { 0 }).sum())
            .unwrap_or(0)
    }

    #[cfg(unix)]
    #[test]
    fn local_remove_never_follows_a_directory_swapped_for_a_link() {
        let d = tmp("rm-swap");
        let outside = tmp("rm-swap-out");
        std::fs::write(outside.join("keep.txt"), b"keep").unwrap();
        std::fs::create_dir_all(outside.join("sub")).unwrap();
        std::fs::write(outside.join("sub/deep.txt"), b"deep").unwrap();
        for i in 0..6 {
            std::fs::create_dir_all(d.join(format!("t/d{i}"))).unwrap();
            for j in 0..10 {
                std::fs::write(d.join(format!("t/d{i}/f{j}")), b"x").unwrap();
            }
        }
        let swapped = Cell::new(false);
        let root = d.join("t");
        let swap = |_: &Progress| {
            if swapped.replace(true) {
                return;
            }
            for e in std::fs::read_dir(&root).unwrap().flatten() {
                let p = e.path();
                if p.is_dir() && std::fs::read_dir(&p).unwrap().count() == 10 {
                    let moved = root.join(format!("moved-{}", p.file_name().unwrap().to_string_lossy()));
                    std::fs::rename(&p, &moved).unwrap();
                    std::os::unix::fs::symlink(&outside, &p).unwrap();
                }
            }
        };
        let r = remove_all(&LocalFs, true, &s(&d), &[tgt("t", "dir")], &AtomicBool::new(false), &swap).unwrap();
        assert!(swapped.get());
        assert_eq!(r.items[0].status, Status::Partial, "{:?}", r.items[0]);
        assert!(!(0..6).any(|i| root.join(format!("d{i}")).exists()));
        assert_eq!(std::fs::read(outside.join("keep.txt")).unwrap(), b"keep");
        assert_eq!(std::fs::read(outside.join("sub/deep.txt")).unwrap(), b"deep");
        std::fs::remove_dir_all(&d).ok();
        std::fs::remove_dir_all(&outside).ok();
    }

    #[cfg(unix)]
    #[test]
    fn remove_tree_refuses_a_top_level_link_and_leaves_its_target() {
        let d = tmp("rm-toplink");
        let outside = tmp("rm-toplink-out");
        std::fs::write(outside.join("keep.txt"), b"keep").unwrap();
        std::os::unix::fs::symlink(&outside, d.join("l")).unwrap();
        let out = LocalFs.remove_tree(&s(&d.join("l")), &TreeCtl { cancel: &|| false, tick: &|_| {}, depth: 0 });
        assert!(out.first.is_some());
        assert_eq!(out.removed, 0);
        assert!(outside.join("keep.txt").exists());
        std::fs::remove_dir_all(&d).ok();
        std::fs::remove_dir_all(&outside).ok();
    }

    fn file_expect(path: &Path) -> Expect {
        let m = LocalFs.lstat(&s(path)).unwrap();
        Expect { size: m.size, mtime: m.mtime, mtime_ns: Some(m.mtime_ns) }
    }

    fn with_expect(name: &str, ftype: &str, e: Expect) -> Target {
        Target { expect: Some(e), ..tgt(name, ftype) }
    }

    #[test]
    fn expected_state_removes_an_unchanged_file() {
        let d = tmp("exp-same");
        std::fs::write(d.join("a"), b"hello").unwrap();
        let e = file_expect(&d.join("a"));
        let r = remove_all(&LocalFs, true, &s(&d), &[with_expect("a", "file", e)], &AtomicBool::new(false), &no_progress).unwrap();
        assert_eq!(r.items[0].status, Status::Removed);
        assert!(!d.join("a").exists());
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn expected_state_keeps_a_file_whose_size_changed() {
        let d = tmp("exp-size");
        std::fs::write(d.join("a"), b"hello").unwrap();
        let e = file_expect(&d.join("a"));
        std::fs::write(d.join("a"), b"hello world").unwrap();
        let r = remove_all(&LocalFs, true, &s(&d), &[with_expect("a", "file", e)], &AtomicBool::new(false), &no_progress).unwrap();
        assert_eq!(r.items[0].status, Status::Changed);
        assert_eq!(r.items[0].code.as_deref(), Some("CHANGED"));
        assert_eq!(std::fs::read(d.join("a")).unwrap(), b"hello world");
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn expected_state_keeps_a_file_whose_mtime_changed() {
        let d = tmp("exp-mtime");
        std::fs::write(d.join("a"), b"hello").unwrap();
        let e = file_expect(&d.join("a"));
        let f = std::fs::OpenOptions::new().write(true).open(d.join("a")).unwrap();
        f.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000)).unwrap();
        drop(f);
        let r = remove_all(&LocalFs, true, &s(&d), &[with_expect("a", "file", e)], &AtomicBool::new(false), &no_progress).unwrap();
        assert_eq!(r.items[0].status, Status::Changed);
        assert!(d.join("a").exists());
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn expected_state_without_a_snapshot_is_ignored() {
        let d = tmp("exp-none");
        std::fs::write(d.join("a"), b"hello").unwrap();
        let r = remove_all(&LocalFs, true, &s(&d), &[tgt("a", "file")], &AtomicBool::new(false), &no_progress).unwrap();
        assert_eq!(r.items[0].status, Status::Removed);
        std::fs::remove_dir_all(&d).ok();
    }

    fn tree_with_files(d: &Path) {
        std::fs::create_dir_all(d.join("t/sub")).unwrap();
        std::fs::write(d.join("t/a.txt"), b"aa").unwrap();
        std::fs::write(d.join("t/sub/b.txt"), b"bbb").unwrap();
    }

    fn dir_target(d: &Path) -> Target {
        Target { manifest: Some(tree_manifest(&LocalFs, true, &s(d), "t").unwrap()), ..tgt("t", "dir") }
    }

    #[test]
    fn manifest_lists_relative_paths_types_and_sizes() {
        let d = tmp("mf-list");
        tree_with_files(&d);
        let m = tree_manifest(&LocalFs, true, &s(&d), "t").unwrap();
        let got: Vec<(&str, Node, u64)> = m.iter().map(|e| (e.path.as_str(), e.ftype, e.size)).collect();
        assert_eq!(got, vec![("a.txt", Node::File, 2), ("sub", Node::Dir, m[1].size), ("sub/b.txt", Node::File, 3)]);
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn manifest_of_a_file_is_refused() {
        let d = tmp("mf-file");
        std::fs::write(d.join("f"), b"x").unwrap();
        assert_eq!(tree_manifest(&LocalFs, true, &s(&d), "f").unwrap_err(), ERR_PATH);
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn manifest_refuses_trees_over_the_limit() {
        let d = tmp("mf-limit");
        std::fs::create_dir(d.join("t")).unwrap();
        for i in 0..=MANIFEST_MAX {
            std::fs::write(d.join("t").join(format!("f{i}")), b"").unwrap();
        }
        assert_eq!(tree_manifest(&LocalFs, true, &s(&d), "t").unwrap_err(), ERR_TOO_MANY);
        std::fs::remove_dir_all(&d).ok();
    }

    #[cfg(unix)]
    #[test]
    fn manifest_does_not_follow_links() {
        let d = tmp("mf-link");
        let outside = tmp("mf-link-out");
        std::fs::write(outside.join("deep.txt"), b"deep").unwrap();
        std::fs::create_dir(d.join("t")).unwrap();
        std::os::unix::fs::symlink(&outside, d.join("t/l")).unwrap();
        let m = tree_manifest(&LocalFs, true, &s(&d), "t").unwrap();
        assert_eq!(m.len(), 1);
        assert_eq!((m[0].path.as_str(), m[0].ftype), ("l", Node::Link));
        std::fs::remove_dir_all(&d).ok();
        std::fs::remove_dir_all(&outside).ok();
    }

    struct Attrs(Mem);

    impl Tree for Attrs {
        fn lstat(&self, p: &str) -> Result<Meta, Fail> {
            assert!(p == "/d", "unexpected lstat {p}");
            self.0.lstat(p)
        }
        fn stat(&self, p: &str) -> Result<Meta, Fail> {
            self.0.stat(p)
        }
        fn list(&self, p: &str) -> Result<Vec<String>, Fail> {
            self.0.list(p)
        }
        fn list_meta(&self, p: &str) -> Result<Vec<(String, Option<Meta>)>, Fail> {
            let mut out = Vec::new();
            for n in self.0.list(p)? {
                let m = self.0.lstat(&self.join(p, &n))?;
                out.push((n, Some(m)));
            }
            Ok(out)
        }
        fn unlink(&self, p: &str) -> Result<(), Fail> {
            self.0.unlink(p)
        }
        fn rmdir(&self, p: &str) -> Result<(), Fail> {
            self.0.rmdir(p)
        }
        fn readlink(&self, p: &str) -> Result<String, Fail> {
            self.0.readlink(p)
        }
    }

    #[test]
    fn manifest_uses_listing_attributes_without_lstat_per_object() {
        let a = Attrs(tree());
        let m = tree_manifest_at(&a, "/d", &|| false).unwrap();
        assert_eq!(m.len(), 4);
    }

    #[test]
    fn manifest_walk_stops_when_cancelled() {
        let m = tree();
        assert!(matches!(tree_manifest_at(&m, "/d", &|| true), Err(Fail::Other(c)) if c == ERR_CANCELLED));
    }

    #[test]
    fn cancelled_guard_leaves_the_folder_and_reports_unknown() {
        let d2 = tmp("mf-cancel2");
        tree_with_files(&d2);
        let t2 = dir_target(&d2);
        let mut rep = RemoveReport { items: Vec::new(), removed: 0, unknown: false, cancelled: false };
        let mut ir = ItemReport { name: "t".into(), path: s(&d2.join("t")), status: Status::NotStarted, removed: 0, left: Vec::new(), code: None, message: None };
        let meta = LocalFs.lstat(&s(&d2.join("t"))).unwrap();
        assert!(!guard_state(&LocalFs, &s(&d2.join("t")), &t2, &meta, &mut ir, &mut rep, &|| true));
        assert_eq!(ir.status, Status::Unknown);
        assert!(rep.unknown && rep.cancelled);
        assert!(d2.join("t/a.txt").exists());
        std::fs::remove_dir_all(&d2).ok();
    }

    #[test]
    fn manifest_removes_an_unchanged_folder() {
        let d = tmp("mf-same");
        tree_with_files(&d);
        let r = remove_all(&LocalFs, true, &s(&d), &[dir_target(&d)], &AtomicBool::new(false), &no_progress).unwrap();
        assert_eq!(r.items[0].status, Status::Removed);
        assert!(!d.join("t").exists());
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn manifest_keeps_everything_when_a_new_file_appeared() {
        let d = tmp("mf-new");
        tree_with_files(&d);
        let t = dir_target(&d);
        std::fs::write(d.join("t/sub/new.txt"), b"fresh").unwrap();
        let r = remove_all(&LocalFs, true, &s(&d), &[t], &AtomicBool::new(false), &no_progress).unwrap();
        assert_eq!(r.items[0].status, Status::Changed);
        assert_eq!(r.removed, 0);
        assert!(d.join("t/a.txt").exists() && d.join("t/sub/b.txt").exists() && d.join("t/sub/new.txt").exists());
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn manifest_keeps_everything_when_a_file_was_modified() {
        let d = tmp("mf-mod");
        tree_with_files(&d);
        let t = dir_target(&d);
        std::fs::write(d.join("t/a.txt"), b"changed!").unwrap();
        let r = remove_all(&LocalFs, true, &s(&d), &[t], &AtomicBool::new(false), &no_progress).unwrap();
        assert_eq!(r.items[0].status, Status::Changed);
        assert!(d.join("t/sub/b.txt").exists());
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn manifest_keeps_everything_when_a_file_disappeared() {
        let d = tmp("mf-gone");
        tree_with_files(&d);
        let t = dir_target(&d);
        std::fs::remove_file(d.join("t/a.txt")).unwrap();
        let r = remove_all(&LocalFs, true, &s(&d), &[t], &AtomicBool::new(false), &no_progress).unwrap();
        assert_eq!(r.items[0].status, Status::Changed);
        assert!(d.join("t/sub/b.txt").exists());
        std::fs::remove_dir_all(&d).ok();
    }
}
