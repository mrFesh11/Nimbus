use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

pub const ERR_DIR: &str = "DIR_EXISTS";
pub const ERR_OPEN: &str = "INPLACE_OPEN";
pub const ERR_UNKNOWN: &str = "INPLACE_UNKNOWN";
pub const ERR_PARTIAL: &str = "INPLACE_PARTIAL";
pub const ERR_DIRECT: &str = "DIRECT_PARTIAL";
pub const ERR_CONFLICT: &str = "CONFLICT";
pub const ERR_NEED_DIRECT: &str = "NEED_DIRECT";
const NAME_MAX: usize = 255;
const TMP_FIXED: usize = 1 + 8 + 8 + 5;

#[derive(Clone, Copy, PartialEq, Eq, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WriteMode {
    Create,
    Replace,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Opts {
    pub mode: WriteMode,
    pub allow_direct: bool,
}

#[derive(Clone, PartialEq, Eq, Debug, Default, Serialize)]
pub struct Written {
    pub direct: bool,
    pub warning: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub struct FsErr {
    pub denied: bool,
    pub definite: bool,
    pub msg: String,
}

impl FsErr {
    pub fn other(msg: impl Into<String>) -> Self {
        FsErr { denied: false, definite: true, msg: msg.into() }
    }

    pub fn transport(msg: impl Into<String>) -> Self {
        FsErr { denied: false, definite: false, msg: msg.into() }
    }
}

impl From<io::Error> for FsErr {
    fn from(e: io::Error) -> Self {
        FsErr { denied: e.kind() == io::ErrorKind::PermissionDenied, definite: true, msg: e.to_string() }
    }
}

pub trait Sink: Write {
    fn sync(&mut self) -> io::Result<()>;
}

impl Sink for std::fs::File {
    fn sync(&mut self) -> io::Result<()> {
        self.sync_all()
    }
}

pub trait ReadSeek: Read + Seek {}
impl<T: Read + Seek> ReadSeek for T {}

trait Source: Read {
    fn rewind(&mut self) -> io::Result<bool>;
}

struct Plain<'a>(&'a mut dyn Read);

impl Read for Plain<'_> {
    fn read(&mut self, b: &mut [u8]) -> io::Result<usize> {
        self.0.read(b)
    }
}

impl Source for Plain<'_> {
    fn rewind(&mut self) -> io::Result<bool> {
        Ok(false)
    }
}

struct Seekable<'a>(&'a mut dyn ReadSeek);

impl Read for Seekable<'_> {
    fn read(&mut self, b: &mut [u8]) -> io::Result<usize> {
        self.0.read(b)
    }
}

impl Source for Seekable<'_> {
    fn rewind(&mut self) -> io::Result<bool> {
        self.0.seek(SeekFrom::Start(0)).map(|_| true)
    }
}

pub fn tmp_name(target: &Path) -> PathBuf {
    let base = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let mut cut = base.len().min(NAME_MAX - TMP_FIXED);
    while !base.is_char_boundary(cut) {
        cut -= 1;
    }
    let mut rnd = [0u8; 4];
    rand::thread_rng().fill_bytes(&mut rnd);
    let hex: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
    target.with_file_name(format!(".{}.nimbus-{}.part", &base[..cut], hex))
}

pub const PROBE_PREFIX: &str = ".nimbus-probe-";
pub const PROBE_TTL_SECS: u64 = 3600;

pub fn is_stale_probe(name: &str, ftype: &str, mtime: u64, now: u64) -> bool {
    ftype == "file" && name.starts_with(PROBE_PREFIX) && mtime > 0 && now.saturating_sub(mtime) >= PROBE_TTL_SECS
}

pub fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Missing,
    File,
    Dir,
}

pub trait RemoteFs {
    fn create_tmp(&self, p: &Path, mode: u32) -> Result<Box<dyn Sink>, FsErr>;
    fn open_trunc(&self, p: &Path) -> Result<Box<dyn Sink>, FsErr>;
    fn open_read(&self, p: &Path) -> Result<Box<dyn Read>, FsErr>;
    fn rename(&self, from: &Path, to: &Path) -> Result<(), String>;
    fn unlink(&self, p: &Path) -> Result<(), String>;
    fn kind(&self, p: &Path) -> Kind;
    fn is_link(&self, p: &Path) -> Result<bool, String>;
}

enum Publish {
    Exists,
    Failed(String),
    FailedKeep(String),
}

struct Ops<'a> {
    create_tmp: &'a dyn Fn(&Path, u32) -> Result<Box<dyn Sink>, FsErr>,
    open_trunc: &'a dyn Fn(&Path) -> Result<Box<dyn Sink>, FsErr>,
    open_read: &'a dyn Fn(&Path) -> Result<Box<dyn Read>, FsErr>,
    rename: &'a dyn Fn(&Path, &Path) -> Result<Option<String>, Publish>,
    unlink: &'a dyn Fn(&Path) -> Result<(), String>,
    kind: &'a dyn Fn(&Path) -> Kind,
    is_link: &'a dyn Fn(&Path) -> Result<bool, String>,
}

fn fill(src: &mut dyn Read, dst: &mut dyn Sink) -> io::Result<u64> {
    let n = io::copy(src, dst)?;
    dst.flush()?;
    dst.sync()?;
    Ok(n)
}

fn write_with(ops: &Ops, target: &Path, src: &mut dyn Source, o: Opts) -> Result<Written, String> {
    let kind = (ops.kind)(target);
    if kind == Kind::Dir {
        return Err(ERR_DIR.into());
    }
    if o.mode == WriteMode::Create && kind != Kind::Missing {
        return Err(ERR_CONFLICT.into());
    }
    let exists = kind == Kind::File;
    let was_link = if exists { (ops.is_link)(target)? } else { false };
    let tmp = tmp_name(target);
    let mut dst = match (ops.create_tmp)(&tmp, if exists { 0o600 } else { 0o644 }) {
        Ok(d) => d,
        Err(e) if e.denied && exists && o.mode == WriteMode::Replace => {
            if !o.allow_direct {
                return Err(ERR_NEED_DIRECT.into());
            }
            if !was_link && (ops.is_link)(target)? {
                return Err(ERR_CONFLICT.into());
            }
            let mut d = (ops.open_trunc)(target).map_err(|e| e.msg)?;
            fill(src, &mut *d).map_err(|e| format!("{ERR_DIRECT}\t{e}"))?;
            return Ok(Written { direct: true, warning: None });
        }
        Err(e) => return Err(e.msg),
    };
    let copied = fill(src, &mut *dst);
    drop(dst);
    let first = match copied {
        Ok(n) => n,
        Err(e) => {
            (ops.unlink)(&tmp).ok();
            return Err(e.to_string());
        }
    };
    if !exists {
        if (ops.kind)(target) != Kind::Missing {
            (ops.unlink)(&tmp).ok();
            return Err(ERR_CONFLICT.into());
        }
        return match (ops.rename)(&tmp, target) {
            Ok(warning) => Ok(Written { direct: false, warning }),
            Err(Publish::Exists) => {
                (ops.unlink)(&tmp).ok();
                Err(ERR_CONFLICT.into())
            }
            Err(Publish::Failed(e)) => {
                (ops.unlink)(&tmp).ok();
                Err(e)
            }
            Err(Publish::FailedKeep(e)) => Err(format!("PUBLISH_FAILED\t{}\t{e}", tmp.display())),
        };
    }
    let rewound = src.rewind().unwrap_or(false);
    let mut tmp_reader: Box<dyn Read>;
    let from: &mut dyn Read = if rewound {
        &mut *src
    } else {
        tmp_reader = match (ops.open_read)(&tmp) {
            Ok(f) => f,
            Err(e) => {
                (ops.unlink)(&tmp).ok();
                return Err(e.msg);
            }
        };
        &mut *tmp_reader
    };
    if !was_link {
        match (ops.is_link)(target) {
            Ok(false) => {}
            Ok(true) => {
                (ops.unlink)(&tmp).ok();
                return Err(ERR_CONFLICT.into());
            }
            Err(e) => {
                (ops.unlink)(&tmp).ok();
                return Err(e);
            }
        }
    }
    let mut to = match (ops.open_trunc)(target) {
        Ok(f) => f,
        Err(e) if e.definite => {
            (ops.unlink)(&tmp).ok();
            return Err(format!("{ERR_OPEN}\t{}", e.msg));
        }
        Err(e) => return Err(format!("{ERR_UNKNOWN}\t{}\t{}", tmp.display(), e.msg)),
    };
    match fill(from, &mut *to) {
        Err(e) => return Err(format!("{ERR_PARTIAL}\t{}\t{e}", tmp.display())),
        Ok(second) if second != first => {
            return Err(format!("{ERR_PARTIAL}\t{}\tисходный файл изменился во время передачи", tmp.display()));
        }
        Ok(_) => {}
    }
    drop(to);
    let warning = (ops.unlink)(&tmp).err().map(|e| format!("{}: {e}", tmp.display()));
    Ok(Written { direct: false, warning })
}

fn write_remote_with(fs: &dyn RemoteFs, target: &Path, src: &mut dyn Source, o: Opts) -> Result<Written, String> {
    let ops = Ops {
        create_tmp: &|p, m| fs.create_tmp(p, m),
        open_trunc: &|p| fs.open_trunc(p),
        open_read: &|p| fs.open_read(p),
        rename: &|a, b| {
            fs.rename(a, b).map(|_| None).map_err(|e| if fs.kind(b) != Kind::Missing { Publish::Exists } else { Publish::Failed(e) })
        },
        unlink: &|p| fs.unlink(p),
        kind: &|p| fs.kind(p),
        is_link: &|p| fs.is_link(p),
    };
    write_with(&ops, target, src, o)
}

pub fn write_remote(fs: &dyn RemoteFs, target: &Path, src: &mut dyn ReadSeek, o: Opts) -> Result<Written, String> {
    write_remote_with(fs, target, &mut Seekable(src), o)
}

pub fn write_remote_stream(fs: &dyn RemoteFs, target: &Path, src: &mut dyn Read, o: Opts) -> Result<Written, String> {
    write_remote_with(fs, target, &mut Plain(src), o)
}

fn local_kind(target: &Path) -> Kind {
    if std::fs::symlink_metadata(target).is_err() {
        return Kind::Missing;
    }
    match std::fs::metadata(target) {
        Ok(m) if m.is_dir() => Kind::Dir,
        _ => Kind::File,
    }
}

fn open_tmp_local(p: &Path, mode: u32) -> io::Result<std::fs::File> {
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, if mode == 0o644 { 0o666 } else { mode });
    #[cfg(not(unix))]
    let _ = mode;
    o.open(p)
}

fn publish_local(tmp: &Path, target: &Path) -> Result<Option<String>, Publish> {
    publish_local_with(tmp, target, &|a, b| std::fs::hard_link(a, b), &|from, to| io::copy(from, to).map(|_| ()), cfg!(unix))
}

#[cfg(unix)]
fn same_file(f: &std::fs::File, path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (f.metadata(), std::fs::symlink_metadata(path)) {
        (Ok(a), Ok(b)) => a.dev() == b.dev() && a.ino() == b.ino(),
        _ => false,
    }
}

#[cfg(not(unix))]
fn same_file(_: &std::fs::File, _: &Path) -> bool {
    false
}

fn publish_local_with(
    tmp: &Path,
    target: &Path,
    link: &dyn Fn(&Path, &Path) -> io::Result<()>,
    copy: &dyn Fn(&mut std::fs::File, &mut std::fs::File) -> io::Result<()>,
    can_verify_identity: bool,
) -> Result<Option<String>, Publish> {
    let removed = || std::fs::remove_file(tmp).err().map(|e| format!("{}: {e}", tmp.display()));
    match link(tmp, target) {
        Ok(()) => Ok(removed()),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Err(Publish::Exists),
        Err(_) => {
            let mut to = match std::fs::OpenOptions::new().write(true).create_new(true).open(target) {
                Ok(f) => f,
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => return Err(Publish::Exists),
                Err(e) => return Err(Publish::Failed(e.to_string())),
            };
            let copied = std::fs::File::open(tmp).and_then(|mut from| {
                copy(&mut from, &mut to)?;
                to.sync_all()
            });
            let ours = can_verify_identity && same_file(&to, target);
            drop(to);
            match copied {
                Ok(()) => Ok(removed()),
                Err(e) if ours => {
                    std::fs::remove_file(target).ok();
                    Err(Publish::FailedKeep(e.to_string()))
                }
                Err(e) if !can_verify_identity => Err(Publish::FailedKeep(format!("{e}\tTARGET_PARTIAL"))),
                Err(e) => Err(Publish::FailedKeep(format!("{e}\tTARGET_CHANGED"))),
            }
        }
    }
}

pub fn write_local(target: &Path, src: &mut dyn Read, o: Opts) -> Result<Written, String> {
    write_local_with(target, src, &open_tmp_local, o)
}

pub fn write_local_with(
    target: &Path,
    src: &mut dyn Read,
    make_tmp: &dyn Fn(&Path, u32) -> io::Result<std::fs::File>,
    o: Opts,
) -> Result<Written, String> {
    let ops = Ops {
        create_tmp: &|p, m| make_tmp(p, m).map(|f| Box::new(f) as Box<dyn Sink>).map_err(FsErr::from),
        open_trunc: &|p| {
            std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .open(p)
                .map(|f| Box::new(f) as Box<dyn Sink>)
                .map_err(FsErr::from)
        },
        open_read: &|p| std::fs::File::open(p).map(|f| Box::new(f) as Box<dyn Read>).map_err(FsErr::from),
        rename: &|a, b| publish_local(a, b),
        unlink: &|p| std::fs::remove_file(p).map_err(|e| e.to_string()),
        kind: &local_kind,
        is_link: &|_| Ok(false),
    };
    write_with(&ops, target, &mut Plain(src), o)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::{HashMap, HashSet};
    use std::rc::Rc;

    const REP: Opts = Opts { mode: WriteMode::Replace, allow_direct: true };
    const NEW: Opts = Opts { mode: WriteMode::Create, allow_direct: false };

    fn write_remote(fs: &dyn RemoteFs, t: &Path, s: &mut dyn ReadSeek) -> Result<Written, String> {
        super::write_remote(fs, t, s, REP)
    }

    fn write_local(t: &Path, s: &mut dyn Read) -> Result<Written, String> {
        super::write_local(t, s, REP)
    }

    fn write_local_with(
        t: &Path,
        s: &mut dyn Read,
        f: &dyn Fn(&Path, u32) -> io::Result<std::fs::File>,
    ) -> Result<Written, String> {
        super::write_local_with(t, s, f, REP)
    }

    fn tmpdir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("nimbus-atomic-{}-{}", name, std::process::id()));
        std::fs::remove_dir_all(&d).ok();
        std::fs::create_dir_all(&d).unwrap();
        std::fs::canonicalize(&d).unwrap()
    }

    struct Cut(usize);
    impl Seek for Cut {
        fn seek(&mut self, _: SeekFrom) -> io::Result<u64> {
            Ok(0)
        }
    }

    impl Read for Cut {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if self.0 == 0 {
                return Err(io::Error::new(io::ErrorKind::ConnectionReset, "cut"));
            }
            self.0 -= 1;
            buf[0] = b'n';
            Ok(1)
        }
    }

    fn leftovers(d: &Path) -> Vec<String> {
        std::fs::read_dir(d)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with('.') && n.contains(".nimbus-") && n.ends_with(".part"))
            .collect()
    }

    #[test]
    fn stale_probe_rule() {
        let now = 100_000;
        let old = now - PROBE_TTL_SECS;
        assert!(is_stale_probe(".nimbus-probe-abc", "file", old, now));
        assert!(!is_stale_probe(".nimbus-probe-abc", "file", old + 1, now));
        assert!(!is_stale_probe(".nimbus-probe-abc", "link", old, now));
        assert!(!is_stale_probe(".nimbus-probe-abc", "dir", old, now));
        assert!(!is_stale_probe(".nimbus-probe-abc", "file", 0, now));
        assert!(!is_stale_probe("nimbus-probe-abc", "file", old, now));
        assert!(!is_stale_probe(".other", "file", old, now));
    }

    #[test]
    fn tmp_name_shape_and_length() {
        let n = tmp_name(Path::new("/d/report.txt"));
        let s = n.file_name().unwrap().to_string_lossy().into_owned();
        assert!(s.starts_with(".report.txt.nimbus-") && s.ends_with(".part"));
        assert_ne!(n, tmp_name(Path::new("/d/report.txt")));
        let long = "я".repeat(200);
        assert!(tmp_name(&Path::new("/d").join(&long)).file_name().unwrap().len() <= 255);
        let ascii = "a".repeat(255);
        assert!(tmp_name(&Path::new("/d").join(&ascii)).file_name().unwrap().len() <= 255);
    }

    #[cfg(unix)]
    #[test]
    fn local_new_file_follows_umask_like_file_create() {
        use std::os::unix::fs::PermissionsExt;
        let d = tmpdir("new");
        let probe = d.join("probe");
        std::fs::File::create(&probe).unwrap();
        let expected = std::fs::metadata(&probe).unwrap().permissions().mode() & 0o777;
        let t = d.join("fresh.txt");
        assert_eq!(write_local(&t, &mut &b"abc"[..]).unwrap(), Written::default());
        assert_eq!(std::fs::read_to_string(&t).unwrap(), "abc");
        assert_eq!(std::fs::metadata(&t).unwrap().permissions().mode() & 0o777, expected);
        assert!(leftovers(&d).is_empty());
        std::fs::remove_dir_all(&d).ok();
    }

    #[cfg(unix)]
    #[test]
    fn local_existing_file_keeps_inode_mode_owner() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let d = tmpdir("inplace");
        let t = d.join("run.sh");
        std::fs::write(&t, "old content").unwrap();
        std::fs::set_permissions(&t, std::fs::Permissions::from_mode(0o750)).unwrap();
        let before = std::fs::metadata(&t).unwrap();
        let seen_mode = RefCell::new(0u32);
        let make = |p: &Path, m: u32| {
            *seen_mode.borrow_mut() = m;
            open_tmp_local(p, m)
        };
        let w = write_local_with(&t, &mut &b"new"[..], &make).unwrap();
        assert_eq!(w, Written::default());
        assert_eq!(*seen_mode.borrow(), 0o600);
        let after = std::fs::metadata(&t).unwrap();
        assert_eq!(std::fs::read_to_string(&t).unwrap(), "new");
        assert_eq!((before.ino(), before.mode(), before.uid(), before.gid()), (after.ino(), after.mode(), after.uid(), after.gid()));
        assert!(leftovers(&d).is_empty());
        std::fs::remove_dir_all(&d).ok();
    }

    #[cfg(unix)]
    #[test]
    fn local_symlink_stays_a_symlink_and_source_changes() {
        let d = tmpdir("link");
        let real = d.join("real.txt");
        let link = d.join("link.txt");
        std::fs::write(&real, "old").unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        write_local(&link, &mut &b"new"[..]).unwrap();
        assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert_eq!(std::fs::read_to_string(&real).unwrap(), "new");
        std::fs::remove_dir_all(&d).ok();
    }

    #[cfg(unix)]
    #[test]
    fn local_dangling_symlink_is_treated_as_existing() {
        let d = tmpdir("dangling");
        let real = d.join("later.txt");
        let link = d.join("link.txt");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        write_local(&link, &mut &b"new"[..]).unwrap();
        assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert_eq!(std::fs::read_to_string(&real).unwrap(), "new");
        assert!(leftovers(&d).is_empty());
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn local_directory_target_is_an_error_and_untouched() {
        let d = tmpdir("dir");
        let t = d.join("name");
        std::fs::create_dir_all(t.join("inner")).unwrap();
        assert_eq!(write_local(&t, &mut &b"x"[..]).unwrap_err(), ERR_DIR);
        assert!(t.join("inner").is_dir());
        assert!(leftovers(&d).is_empty());
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn local_interrupted_write_keeps_original_and_foreign_part_file() {
        let d = tmpdir("cut");
        let t = d.join("report.txt");
        std::fs::write(&t, "old").unwrap();
        let foreign = d.join("report.txt.nimbus-part");
        std::fs::write(&foreign, "someone else").unwrap();
        assert!(write_local(&t, &mut Cut(3)).is_err());
        assert_eq!(std::fs::read_to_string(&t).unwrap(), "old");
        assert_eq!(std::fs::read_to_string(&foreign).unwrap(), "someone else");
        assert!(leftovers(&d).is_empty());
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn local_long_name_works() {
        let d = tmpdir("long");
        let t = d.join("a".repeat(250));
        std::fs::write(&t, "old").unwrap();
        write_local(&t, &mut &b"new"[..]).unwrap();
        assert_eq!(std::fs::read_to_string(&t).unwrap(), "new");
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn local_denied_temp_falls_back_to_direct_write_but_other_errors_do_not() {
        let d = tmpdir("deny");
        let t = d.join("report.txt");
        std::fs::write(&t, "old").unwrap();
        let deny = |_: &Path, _: u32| -> io::Result<std::fs::File> { Err(io::Error::from(io::ErrorKind::PermissionDenied)) };
        let w = write_local_with(&t, &mut &b"new"[..], &deny).unwrap();
        assert!(w.direct);
        assert_eq!(std::fs::read_to_string(&t).unwrap(), "new");
        let quota = |_: &Path, _: u32| -> io::Result<std::fs::File> { Err(io::Error::new(io::ErrorKind::Other, "quota exceeded")) };
        assert!(write_local_with(&t, &mut &b"third"[..], &quota).is_err());
        assert_eq!(std::fs::read_to_string(&t).unwrap(), "new");
        let missing = d.join("none.txt");
        assert!(write_local_with(&missing, &mut &b"x"[..], &quota).is_err());
        assert!(!missing.exists());
        std::fs::remove_dir_all(&d).ok();
    }

    #[cfg(unix)]
    #[test]
    fn local_unopenable_target_leaves_it_and_removes_temp() {
        use std::os::unix::fs::PermissionsExt;
        let d = tmpdir("noopen");
        let t = d.join("ro.txt");
        std::fs::write(&t, "old").unwrap();
        std::fs::set_permissions(&t, std::fs::Permissions::from_mode(0o444)).unwrap();
        let is_root = std::fs::OpenOptions::new().write(true).open(&t).is_ok();
        if !is_root {
            let e = write_local(&t, &mut &b"new"[..]).unwrap_err();
            assert!(e.starts_with(ERR_OPEN));
            assert_eq!(std::fs::read_to_string(&t).unwrap(), "old");
            assert!(leftovers(&d).is_empty());
        }
        std::fs::remove_dir_all(&d).ok();
    }

    type Files = Rc<RefCell<HashMap<PathBuf, Vec<u8>>>>;

    #[derive(Default)]
    struct Mem {
        files: Files,
        dirs: HashSet<PathBuf>,
        tmp_modes: RefCell<Vec<u32>>,
        tmp_err: Option<FsErr>,
        open_target_err: Option<FsErr>,
        write_target_fail_after: Option<usize>,
        unlink_tmp_fails: bool,
        reads: Rc<RefCell<usize>>,
        kind_calls: RefCell<usize>,
        link_checks: std::cell::Cell<usize>,
        link_from_check: Option<usize>,
        link_fails: bool,
        appear_at_kind_call: Option<(usize, PathBuf)>,
        appear_in_rename: bool,
    }

    struct MemFile {
        files: Files,
        path: PathBuf,
        budget: Option<usize>,
    }
    impl Write for MemFile {
        fn write(&mut self, b: &[u8]) -> io::Result<usize> {
            let n = match self.budget {
                Some(0) => return Err(io::Error::new(io::ErrorKind::BrokenPipe, "dropped")),
                Some(k) => b.len().min(k),
                None => b.len(),
            };
            if let Some(k) = self.budget.as_mut() {
                *k -= n;
            }
            self.files.borrow_mut().get_mut(&self.path).unwrap().extend_from_slice(&b[..n]);
            Ok(n)
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    impl Sink for MemFile {
        fn sync(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    impl RemoteFs for Mem {
        fn create_tmp(&self, p: &Path, mode: u32) -> Result<Box<dyn Sink>, FsErr> {
            if let Some(e) = &self.tmp_err {
                if p.to_string_lossy().ends_with(".part") {
                    return Err(e.clone());
                }
            }
            if self.files.borrow().contains_key(p) {
                return Err(FsErr::other("exists"));
            }
            self.tmp_modes.borrow_mut().push(mode);
            self.files.borrow_mut().insert(p.to_path_buf(), Vec::new());
            Ok(Box::new(MemFile { files: self.files.clone(), path: p.to_path_buf(), budget: None }))
        }
        fn open_trunc(&self, p: &Path) -> Result<Box<dyn Sink>, FsErr> {
            if let Some(e) = &self.open_target_err {
                return Err(e.clone());
            }
            self.files.borrow_mut().insert(p.to_path_buf(), Vec::new());
            Ok(Box::new(MemFile { files: self.files.clone(), path: p.to_path_buf(), budget: self.write_target_fail_after }))
        }
        fn open_read(&self, p: &Path) -> Result<Box<dyn Read>, FsErr> {
            *self.reads.borrow_mut() += 1;
            let v = self.files.borrow().get(p).cloned().ok_or_else(|| FsErr::other("missing"))?;
            Ok(Box::new(io::Cursor::new(v)))
        }
        fn rename(&self, from: &Path, to: &Path) -> Result<(), String> {
            if self.appear_in_rename {
                self.files.borrow_mut().insert(to.to_path_buf(), b"theirs".to_vec());
            }
            let mut f = self.files.borrow_mut();
            if f.contains_key(to) {
                return Err("exists".into());
            }
            let v = f.remove(from).ok_or("missing")?;
            f.insert(to.to_path_buf(), v);
            Ok(())
        }
        fn unlink(&self, p: &Path) -> Result<(), String> {
            if self.unlink_tmp_fails && p.to_string_lossy().ends_with(".part") {
                return Err("busy".into());
            }
            self.files.borrow_mut().remove(p).map(|_| ()).ok_or_else(|| "missing".to_string())
        }
        fn is_link(&self, _: &Path) -> Result<bool, String> {
            let n = self.link_checks.get() + 1;
            self.link_checks.set(n);
            if self.link_fails { Err("lstat failed".into()) } else { Ok(self.link_from_check.map_or(false, |from| n >= from)) }
        }
        fn kind(&self, p: &Path) -> Kind {
            *self.kind_calls.borrow_mut() += 1;
            if let Some((n, path)) = &self.appear_at_kind_call {
                if *self.kind_calls.borrow() == *n {
                    self.files.borrow_mut().insert(path.clone(), b"theirs".to_vec());
                }
            }
            if self.dirs.contains(p) {
                Kind::Dir
            } else if self.files.borrow().contains_key(p) {
                Kind::File
            } else {
                Kind::Missing
            }
        }
    }

    fn with_file(target: &str, content: &str) -> Mem {
        let m = Mem::default();
        m.files.borrow_mut().insert(PathBuf::from(target), content.as_bytes().to_vec());
        m
    }

    fn parts(m: &Mem) -> Vec<PathBuf> {
        m.files.borrow().keys().filter(|k| k.to_string_lossy().ends_with(".part")).cloned().collect()
    }

    #[test]
    fn remote_new_file_is_created_with_0644_and_renamed_without_chmod() {
        let m = Mem::default();
        assert_eq!(write_remote(&m, Path::new("/r/fresh.txt"), &mut io::Cursor::new(&b"x"[..])).unwrap(), Written::default());
        assert_eq!(m.files.borrow()[Path::new("/r/fresh.txt")], b"x");
        assert_eq!(m.files.borrow().len(), 1);
        assert_eq!(*m.tmp_modes.borrow(), vec![0o644]);
    }

    #[test]
    fn remote_existing_file_is_streamed_in_place_and_temp_removed() {
        let m = with_file("/r/a b.txt", "old");
        assert_eq!(write_remote(&m, Path::new("/r/a b.txt"), &mut io::Cursor::new(&b"new"[..])).unwrap(), Written::default());
        assert_eq!(m.files.borrow()[Path::new("/r/a b.txt")], b"new");
        assert_eq!(m.files.borrow().len(), 1);
        assert_eq!(*m.tmp_modes.borrow(), vec![0o600]);
    }

    #[test]
    fn remote_unopenable_target_reports_open_error_and_removes_temp() {
        let mut m = with_file("/r/a.txt", "old");
        m.open_target_err = Some(FsErr::other("permission denied"));
        let e = write_remote(&m, Path::new("/r/a.txt"), &mut io::Cursor::new(&b"new"[..])).unwrap_err();
        assert!(e.starts_with("INPLACE_OPEN\t"));
        assert_eq!(m.files.borrow()[Path::new("/r/a.txt")], b"old");
        assert!(parts(&m).is_empty());
    }

    #[test]
    fn remote_failure_after_truncate_keeps_full_temp_copy() {
        let mut m = with_file("/r/a.txt", "old");
        m.write_target_fail_after = Some(2);
        let e = write_remote(&m, Path::new("/r/a.txt"), &mut io::Cursor::new(&b"new data"[..])).unwrap_err();
        let kept = parts(&m);
        assert_eq!(kept.len(), 1);
        assert!(e.starts_with("INPLACE_PARTIAL\t"));
        assert!(e.contains(&kept[0].display().to_string()));
        assert_eq!(m.files.borrow()[&kept[0]], b"new data");
    }

    #[test]
    fn remote_temp_removal_failure_is_only_a_warning() {
        let mut m = with_file("/r/a.txt", "old");
        m.unlink_tmp_fails = true;
        let w = write_remote(&m, Path::new("/r/a.txt"), &mut io::Cursor::new(&b"new"[..])).unwrap();
        assert!(w.warning.is_some());
        assert_eq!(m.files.borrow()[Path::new("/r/a.txt")], b"new");
    }

    #[test]
    fn remote_overwrite_sends_data_from_source_not_back_from_temp() {
        let m = with_file("/r/a.txt", "old");
        let reads = m.reads.clone();
        write_remote(&m, Path::new("/r/a.txt"), &mut io::Cursor::new(&b"new"[..])).unwrap();
        assert_eq!(*reads.borrow(), 0);
        assert_eq!(m.files.borrow()[Path::new("/r/a.txt")], b"new");
    }

    struct Shrinking {
        data: Vec<u8>,
        pos: usize,
        pass: u8,
    }

    impl Read for Shrinking {
        fn read(&mut self, b: &mut [u8]) -> io::Result<usize> {
            let end = if self.pass == 0 { self.data.len() } else { self.data.len() - 2 };
            let n = b.len().min(end.saturating_sub(self.pos));
            b[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
            self.pos += n;
            Ok(n)
        }
    }

    impl Seek for Shrinking {
        fn seek(&mut self, _: SeekFrom) -> io::Result<u64> {
            self.pos = 0;
            self.pass = 1;
            Ok(0)
        }
    }

    struct NoSeek(io::Cursor<Vec<u8>>);

    impl Read for NoSeek {
        fn read(&mut self, b: &mut [u8]) -> io::Result<usize> {
            self.0.read(b)
        }
    }

    impl Seek for NoSeek {
        fn seek(&mut self, _: SeekFrom) -> io::Result<u64> {
            Err(io::Error::new(io::ErrorKind::Unsupported, "no seek"))
        }
    }

    #[test]
    fn remote_source_changed_between_passes_is_reported_and_temp_kept() {
        let m = with_file("/r/a.txt", "old");
        let mut s = Shrinking { data: b"abcdef".to_vec(), pos: 0, pass: 0 };
        let e = write_remote(&m, Path::new("/r/a.txt"), &mut s).unwrap_err();
        assert!(e.starts_with("INPLACE_PARTIAL\t"));
        assert!(e.contains("изменился"));
        assert_eq!(parts(&m).len(), 1);
    }

    #[test]
    fn remote_unseekable_source_falls_back_to_reading_the_temp() {
        let m = with_file("/r/a.txt", "old");
        let mut s = NoSeek(io::Cursor::new(b"new".to_vec()));
        write_remote(&m, Path::new("/r/a.txt"), &mut s).unwrap();
        assert_eq!(m.files.borrow()[Path::new("/r/a.txt")], b"new");
        assert_eq!(*m.reads.borrow(), 1);
        assert!(parts(&m).is_empty());
    }

    #[test]
    fn remote_transport_error_on_open_target_keeps_temp_and_says_unknown() {
        let mut m = with_file("/r/a.txt", "old");
        m.open_target_err = Some(FsErr::transport("connection lost"));
        let e = write_remote(&m, Path::new("/r/a.txt"), &mut io::Cursor::new(&b"new"[..])).unwrap_err();
        assert!(e.starts_with("INPLACE_UNKNOWN\t"));
        assert_eq!(parts(&m).len(), 1);
    }

    #[test]
    fn remote_direct_write_failure_is_reported_as_direct_partial() {
        let mut m = with_file("/r/a.txt", "old");
        m.tmp_err = Some(FsErr { denied: true, definite: true, msg: "permission denied".into() });
        m.write_target_fail_after = Some(1);
        let e = write_remote(&m, Path::new("/r/a.txt"), &mut io::Cursor::new(&b"new data"[..])).unwrap_err();
        assert!(e.starts_with("DIRECT_PARTIAL\t"));
        assert!(parts(&m).is_empty());
    }

    #[test]
    fn remote_directory_target_is_refused_without_side_effects() {
        let mut m = Mem::default();
        m.dirs.insert(PathBuf::from("/r/d"));
        assert_eq!(write_remote(&m, Path::new("/r/d"), &mut io::Cursor::new(&b"x"[..])).unwrap_err(), ERR_DIR);
        assert!(m.files.borrow().is_empty());
    }

    #[test]
    fn remote_interrupted_transfer_keeps_original_and_foreign_part_file() {
        let m = with_file("/r/a.txt", "old");
        m.files.borrow_mut().insert(PathBuf::from("/r/a.txt.nimbus-part"), b"foreign".to_vec());
        assert!(write_remote(&m, Path::new("/r/a.txt"), &mut Cut(2)).is_err());
        assert_eq!(m.files.borrow()[Path::new("/r/a.txt")], b"old");
        assert_eq!(m.files.borrow()[Path::new("/r/a.txt.nimbus-part")], b"foreign");
        assert_eq!(m.files.borrow().len(), 2);
    }

    #[test]
    fn remote_replace_refuses_a_target_that_became_a_link_before_truncation() {
        let mut m = with_file("/r/a.txt", "old");
        m.link_from_check = Some(2);
        let e = write_remote(&m, Path::new("/r/a.txt"), &mut io::Cursor::new(&b"new"[..])).unwrap_err();
        assert_eq!(e, "CONFLICT");
        assert_eq!(m.files.borrow()[Path::new("/r/a.txt")], b"old");
        assert!(parts(&m).is_empty());
    }

    #[test]
    fn remote_direct_write_refuses_a_target_that_became_a_link() {
        let mut m = with_file("/r/a.txt", "old");
        m.tmp_err = Some(FsErr { denied: true, definite: true, msg: "permission denied".into() });
        m.link_from_check = Some(2);
        let e = write_remote(&m, Path::new("/r/a.txt"), &mut io::Cursor::new(&b"new"[..])).unwrap_err();
        assert_eq!(e, "CONFLICT");
        assert_eq!(m.files.borrow()[Path::new("/r/a.txt")], b"old");
    }

    #[test]
    fn remote_replace_still_writes_through_a_link_that_was_one_from_the_start() {
        let mut m = with_file("/r/a.txt", "old");
        m.link_from_check = Some(1);
        write_remote(&m, Path::new("/r/a.txt"), &mut io::Cursor::new(&b"new"[..])).unwrap();
        assert_eq!(m.files.borrow()[Path::new("/r/a.txt")], b"new");
    }

    #[test]
    fn remote_replace_reports_a_failed_link_check_instead_of_assuming_no_link() {
        let mut m = with_file("/r/a.txt", "old");
        m.link_fails = true;
        let e = write_remote(&m, Path::new("/r/a.txt"), &mut io::Cursor::new(&b"new"[..])).unwrap_err();
        assert_eq!(e, "lstat failed");
        assert_eq!(m.files.borrow()[Path::new("/r/a.txt")], b"old");
    }

    #[test]
    fn remote_denied_temp_writes_directly_but_quota_is_an_error() {
        let mut m = with_file("/r/a.txt", "old");
        m.tmp_err = Some(FsErr { denied: true, definite: true, msg: "permission denied".into() });
        assert!(write_remote(&m, Path::new("/r/a.txt"), &mut io::Cursor::new(&b"new"[..])).unwrap().direct);
        assert_eq!(m.files.borrow()[Path::new("/r/a.txt")], b"new");
        let mut m = with_file("/r/a.txt", "old");
        m.tmp_err = Some(FsErr::other("quota exceeded"));
        assert!(write_remote(&m, Path::new("/r/a.txt"), &mut io::Cursor::new(&b"new"[..])).is_err());
        assert_eq!(m.files.borrow()[Path::new("/r/a.txt")], b"old");
    }

    #[test]
    fn remote_create_refuses_existing_target_without_touching_it() {
        let m = with_file("/r/a.txt", "old");
        let e = super::write_remote(&m, Path::new("/r/a.txt"), &mut io::Cursor::new(&b"new"[..]), NEW).unwrap_err();
        assert_eq!(e, "CONFLICT");
        assert_eq!(m.files.borrow()[Path::new("/r/a.txt")], b"old");
        assert_eq!(m.files.borrow().len(), 1);
    }

    #[test]
    fn remote_create_detects_target_appearing_before_publish() {
        let mut m = Mem::default();
        m.appear_at_kind_call = Some((2, PathBuf::from("/r/a.txt")));
        let e = super::write_remote(&m, Path::new("/r/a.txt"), &mut io::Cursor::new(&b"new"[..]), NEW).unwrap_err();
        assert_eq!(e, "CONFLICT");
        assert_eq!(m.files.borrow()[Path::new("/r/a.txt")], b"theirs");
        assert!(parts(&m).is_empty());
    }

    #[test]
    fn remote_create_detects_target_appearing_during_rename() {
        let mut m = Mem::default();
        m.appear_in_rename = true;
        let e = super::write_remote(&m, Path::new("/r/a.txt"), &mut io::Cursor::new(&b"new"[..]), NEW).unwrap_err();
        assert_eq!(e, "CONFLICT");
        assert_eq!(m.files.borrow()[Path::new("/r/a.txt")], b"theirs");
        assert!(parts(&m).is_empty());
    }

    #[test]
    fn remote_create_without_temp_permission_is_a_plain_error_even_with_direct_allowed() {
        let mut m = Mem::default();
        m.tmp_err = Some(FsErr { denied: true, definite: true, msg: "permission denied".into() });
        for allow in [false, true] {
            let o = Opts { mode: WriteMode::Create, allow_direct: allow };
            let e = super::write_remote(&m, Path::new("/r/a.txt"), &mut io::Cursor::new(&b"x"[..]), o).unwrap_err();
            assert_eq!(e, "permission denied");
            assert!(m.files.borrow().is_empty());
        }
    }

    #[test]
    fn remote_replace_without_temp_permission_needs_consent_and_keeps_target() {
        let mut m = with_file("/r/a.txt", "old");
        m.tmp_err = Some(FsErr { denied: true, definite: true, msg: "permission denied".into() });
        let o = Opts { mode: WriteMode::Replace, allow_direct: false };
        let e = super::write_remote(&m, Path::new("/r/a.txt"), &mut io::Cursor::new(&b"new"[..]), o).unwrap_err();
        assert_eq!(e, "NEED_DIRECT");
        assert_eq!(m.files.borrow()[Path::new("/r/a.txt")], b"old");
    }

    #[test]
    fn local_create_never_replaces_and_publishes_exclusively() {
        let d = tmpdir("create");
        let t = d.join("a.txt");
        std::fs::write(&t, "old").unwrap();
        assert_eq!(super::write_local(&t, &mut &b"new"[..], NEW).unwrap_err(), "CONFLICT");
        assert_eq!(std::fs::read_to_string(&t).unwrap(), "old");
        assert!(leftovers(&d).is_empty());
        let fresh = d.join("b.txt");
        super::write_local(&fresh, &mut &b"b"[..], NEW).unwrap();
        assert_eq!(std::fs::read_to_string(&fresh).unwrap(), "b");
        assert!(leftovers(&d).is_empty());
        let tmp = d.join(".x.part");
        std::fs::write(&tmp, "x").unwrap();
        assert!(publish_local(&tmp, &t).is_err());
        assert_eq!(std::fs::read_to_string(&t).unwrap(), "old");
        std::fs::remove_dir_all(&d).ok();
    }

    #[cfg(unix)]
    #[test]
    fn local_publish_copy_failure_removes_our_target_keeps_part_and_is_not_a_conflict() {
        let d = tmpdir("enospc");
        let tmp = d.join(".a.part");
        let target = d.join("a.txt");
        std::fs::write(&tmp, "full").unwrap();
        let nolink = |_: &Path, _: &Path| -> io::Result<()> { Err(io::Error::from(io::ErrorKind::Unsupported)) };
        let nospace = |_: &mut std::fs::File, _: &mut std::fs::File| -> io::Result<()> { Err(io::Error::new(io::ErrorKind::Other, "no space left on device")) };
        match publish_local_with(&tmp, &target, &nolink, &nospace, true) {
            Err(Publish::FailedKeep(e)) => assert!(e.contains("no space")),
            _ => panic!("expected FailedKeep"),
        }
        assert!(!target.exists());
        assert_eq!(std::fs::read_to_string(&tmp).unwrap(), "full");
        std::fs::write(&target, "theirs").unwrap();
        assert!(matches!(publish_local_with(&tmp, &target, &nolink, &nospace, true), Err(Publish::Exists)));
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "theirs");
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn local_publish_without_identity_check_keeps_partial_target_and_marks_it() {
        let d = tmpdir("noverify");
        let tmp = d.join(".a.part");
        let target = d.join("a.txt");
        std::fs::write(&tmp, "full").unwrap();
        let nolink = |_: &Path, _: &Path| -> io::Result<()> { Err(io::Error::from(io::ErrorKind::Unsupported)) };
        let half = |_: &mut std::fs::File, to: &mut std::fs::File| -> io::Result<()> {
            to.write_all(b"fu")?;
            Err(io::Error::new(io::ErrorKind::Other, "no space"))
        };
        match publish_local_with(&tmp, &target, &nolink, &half, false) {
            Err(Publish::FailedKeep(e)) => assert!(e.ends_with("\tTARGET_PARTIAL")),
            _ => panic!("expected FailedKeep"),
        }
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "fu");
        assert_eq!(std::fs::read_to_string(&tmp).unwrap(), "full");
        std::fs::remove_dir_all(&d).ok();
    }

    #[cfg(unix)]
    #[test]
    fn local_publish_failure_does_not_delete_a_target_replaced_by_someone_else() {
        let d = tmpdir("swapped");
        let tmp = d.join(".a.part");
        let target = d.join("a.txt");
        std::fs::write(&tmp, "full").unwrap();
        let nolink = |_: &Path, _: &Path| -> io::Result<()> { Err(io::Error::from(io::ErrorKind::Unsupported)) };
        let t2 = target.clone();
        let swap = move |_: &mut std::fs::File, _: &mut std::fs::File| -> io::Result<()> {
            std::fs::remove_file(&t2).unwrap();
            std::fs::write(&t2, "theirs").unwrap();
            Err(io::Error::new(io::ErrorKind::Other, "no space"))
        };
        match publish_local_with(&tmp, &target, &nolink, &swap, true) {
            Err(Publish::FailedKeep(e)) => assert!(e.ends_with("\tTARGET_CHANGED")),
            _ => panic!("expected FailedKeep"),
        }
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "theirs");
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn local_denied_temp_needs_consent_without_touching_target() {
        let d = tmpdir("needdirect");
        let t = d.join("a.txt");
        std::fs::write(&t, "old").unwrap();
        let deny = |_: &Path, _: u32| -> io::Result<std::fs::File> { Err(io::Error::from(io::ErrorKind::PermissionDenied)) };
        let o = Opts { mode: WriteMode::Replace, allow_direct: false };
        assert_eq!(super::write_local_with(&t, &mut &b"new"[..], &deny, o).unwrap_err(), "NEED_DIRECT");
        assert_eq!(std::fs::read_to_string(&t).unwrap(), "old");
        std::fs::remove_dir_all(&d).ok();
    }
}
