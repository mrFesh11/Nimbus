use crate::atomic::{self, Written};
use crate::ssh::{self, ControlMap, Retry, ServerCfg, SftpFs};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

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

fn dir() -> PathBuf {
    PathBuf::from(env("NIMBUS_IT_DIR"))
}

fn fresh() -> ControlMap {
    Arc::new(Mutex::new(HashMap::new()))
}

const REPLACE: atomic::Opts = atomic::Opts { mode: atomic::WriteMode::Replace, allow_direct: false };
const CREATE: atomic::Opts = atomic::Opts { mode: atomic::WriteMode::Create, allow_direct: false };

fn upload_opts(remote: &Path, src: &mut dyn atomic::ReadSeek, o: atomic::Opts) -> Result<Written, String> {
    let src = std::cell::RefCell::new(src);
    ssh::with_session(&fresh(), &cfg(), Retry::Never, |sess| {
        let sftp = sess.sftp().map_err(|e| e.to_string())?;
        atomic::write_remote(&SftpFs(&sftp), remote, &mut **src.borrow_mut(), o)
    })
}

fn upload_from(remote: &Path, src: &mut dyn atomic::ReadSeek) -> Result<Written, String> {
    upload_opts(remote, src, REPLACE)
}

fn upload(remote: &Path, data: &[u8]) -> Result<Written, String> {
    upload_from(remote, &mut std::io::Cursor::new(data))
}

fn download(remote: &Path, local: &Path) -> Result<Written, String> {
    ssh::with_session(&fresh(), &cfg(), Retry::Safe, |sess| {
        let sftp = sess.sftp().map_err(|e| e.to_string())?;
        let mut src = sftp.open(remote).map_err(|e| e.to_string())?;
        atomic::write_local(local, &mut src, REPLACE)
    })
}

fn read_remote(remote: &Path) -> Vec<u8> {
    ssh::with_session(&fresh(), &cfg(), Retry::Never, |sess| {
        let sftp = sess.sftp().map_err(|e| e.to_string())?;
        let mut v = Vec::new();
        sftp.open(remote).map_err(|e| e.to_string())?.read_to_end(&mut v).map_err(|e| e.to_string())?;
        Ok(v)
    })
    .unwrap()
}

fn names() -> Vec<String> {
    ssh::with_session(&fresh(), &cfg(), Retry::Never, |sess| {
        let sftp = sess.sftp().map_err(|e| e.to_string())?;
        let l = sftp.readdir(&dir()).map_err(|e| e.to_string())?;
        Ok(l.into_iter().map(|(p, _)| p.file_name().unwrap().to_string_lossy().into_owned()).collect())
    })
    .unwrap()
}

fn parts_of(name: &str) -> Vec<String> {
    let prefix = format!(".{name}.nimbus-");
    names().into_iter().filter(|n| n.starts_with(&prefix) && n.ends_with(".part")).collect()
}

fn parts() -> Vec<String> {
    names().into_iter().filter(|n| n.starts_with('.') && n.ends_with(".part")).collect()
}

fn stat(p: &Path) -> ssh2::FileStat {
    ssh::with_session(&fresh(), &cfg(), Retry::Never, |sess| {
        sess.sftp().map_err(|e| e.to_string())?.stat(p).map_err(|e| e.to_string())
    })
    .unwrap()
}

fn scratch(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("nimbus-it-{}-{}", name, std::process::id()));
    std::fs::remove_dir_all(&d).ok();
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn pattern(len: usize, seed: u64) -> Vec<u8> {
    let mut x = seed | 1;
    let mut v = Vec::with_capacity(len);
    while v.len() < len {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        v.extend_from_slice(&x.to_le_bytes());
    }
    v.truncate(len);
    v
}

fn sha(p: &Path) -> String {
    let o = Command::new("sha256sum").arg(p).output().unwrap();
    String::from_utf8_lossy(&o.stdout).split_whitespace().next().unwrap().to_string()
}

fn kill_session() {
    let c = env("NIMBUS_IT_CONTAINER");
    let u = env("NIMBUS_IT_USER");
    Command::new("docker").args(["exec", &c, "pkill", "-KILL", "-u", &u]).status().unwrap();
}

struct KillAfter {
    data: Vec<u8>,
    pos: usize,
    at: usize,
    done: bool,
}

impl std::io::Seek for KillAfter {
    fn seek(&mut self, _: std::io::SeekFrom) -> std::io::Result<u64> {
        self.pos = 0;
        Ok(0)
    }
}

impl Read for KillAfter {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if !self.done && self.pos >= self.at {
            self.done = true;
            kill_session();
            std::thread::sleep(std::time::Duration::from_millis(300));
        }
        let n = buf.len().min(self.data.len() - self.pos).min(32 * 1024);
        buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
        self.pos += n;
        Ok(n)
    }
}

#[test]
#[ignore]
fn it_new_file_mode_matches_plain_create() {
    let base = dir().join("baseline.txt");
    ssh::with_session(&fresh(), &cfg(), Retry::Never, |sess| {
        let sftp = sess.sftp().map_err(|e| e.to_string())?;
        sftp.create(&base).map_err(|e| e.to_string())?.write_all(b"x").map_err(|e| e.to_string())
    })
    .unwrap();
    let t = dir().join("new.txt");
    assert_eq!(upload(&t, b"hello").unwrap(), Written::default());
    assert_eq!(read_remote(&t), b"hello");
    let (a, b) = (stat(&base), stat(&t));
    println!("IT new: mode {:o} baseline {:o} uid {:?}", b.perm.unwrap() & 0o777, a.perm.unwrap() & 0o777, b.uid);
    assert_eq!(a.perm.unwrap() & 0o777, b.perm.unwrap() & 0o777);
    assert!(parts_of("new.txt").is_empty());
}

#[test]
#[ignore]
fn it_overwrite_keeps_owner_group_mode() {
    let t = dir().join("owned.txt");
    let before = stat(&t);
    let me = stat(&dir().join("baseline.txt").parent().unwrap().to_path_buf());
    println!("IT owned before: uid {:?} gid {:?} mode {:o} (dir uid {:?})", before.uid, before.gid, before.perm.unwrap() & 0o7777, me.uid);
    assert_eq!(upload(&t, b"changed content").unwrap(), Written::default());
    let after = stat(&t);
    assert_eq!(read_remote(&t), b"changed content");
    assert_eq!((before.uid, before.gid, before.perm), (after.uid, after.gid, after.perm));
    assert!(parts_of("owned.txt").is_empty());
}

#[test]
#[ignore]
fn it_symlink_stays_and_source_changes() {
    let real = dir().join("real.txt");
    let link = dir().join("link.txt");
    upload(&real, b"old").unwrap();
    ssh::with_session(&fresh(), &cfg(), Retry::Never, |sess| {
        let sftp = sess.sftp().map_err(|e| e.to_string())?;
        sftp.unlink(&link).ok();
        sftp.symlink(Path::new("real.txt"), &link).map_err(|e| e.to_string())
    })
    .unwrap();
    upload(&link, b"through link").unwrap();
    let is_link = ssh::with_session(&fresh(), &cfg(), Retry::Never, |sess| {
        let st = sess.sftp().map_err(|e| e.to_string())?.lstat(&link).map_err(|e| e.to_string())?;
        Ok(st.file_type().is_symlink())
    })
    .unwrap();
    assert!(is_link);
    assert_eq!(read_remote(&real), b"through link");
    assert!(parts_of("real.txt").is_empty() && parts_of("link.txt").is_empty());
}

#[test]
#[ignore]
fn it_dangling_symlink_is_written_through() {
    let link = dir().join("dangling.txt");
    ssh::with_session(&fresh(), &cfg(), Retry::Never, |sess| {
        let sftp = sess.sftp().map_err(|e| e.to_string())?;
        sftp.unlink(&link).ok();
        sftp.symlink(Path::new("later.txt"), &link).map_err(|e| e.to_string())
    })
    .unwrap();
    let r = upload(&link, b"into dangling");
    println!("IT dangling: {r:?}");
    r.unwrap();
    assert_eq!(read_remote(&dir().join("later.txt")), b"into dangling");
}

#[test]
#[ignore]
fn it_directory_target_is_refused() {
    let d = dir().join("adir");
    ssh::with_session(&fresh(), &cfg(), Retry::Never, |sess| {
        let sftp = sess.sftp().map_err(|e| e.to_string())?;
        sftp.mkdir(&d, 0o755).ok();
        sftp.create(&d.join("inner.txt")).map_err(|e| e.to_string())?.write_all(b"i").map_err(|e| e.to_string())
    })
    .unwrap();
    assert_eq!(upload(&d, b"x").unwrap_err(), "DIR_EXISTS");
    assert_eq!(read_remote(&d.join("inner.txt")), b"i");
    assert!(parts_of("adir").is_empty());
}

#[test]
#[ignore]
fn it_awkward_names() {
    for n in ["with space.txt", "файл кириллица.txt", "it's.txt", "-leading dash.txt", "semi;colon $x `y`.txt"] {
        let t = dir().join(n);
        upload(&t, b"first").unwrap_or_else(|e| panic!("{n} new: {e}"));
        assert_eq!(read_remote(&t), b"first");
        upload(&t, b"second").unwrap_or_else(|e| panic!("{n} overwrite: {e}"));
        assert_eq!(read_remote(&t), b"second");
        assert!(parts_of(n).is_empty(), "{n}");
    }
}

#[test]
#[ignore]
fn it_big_file_roundtrip_by_sha256() {
    let s = scratch("big");
    let remote = dir().join("big.bin");
    for (i, seed) in [11u64, 22].iter().enumerate() {
        let src = s.join(format!("src{i}.bin"));
        std::fs::write(&src, pattern(20 * 1024 * 1024, *seed)).unwrap();
        upload_from(&remote, &mut std::fs::File::open(&src).unwrap()).unwrap();
        let back = s.join("back.bin");
        download(&remote, &back).unwrap();
        println!("IT big #{i}: {} == {}", sha(&src), sha(&back));
        assert_eq!(sha(&src), sha(&back));
    }
    let existing = s.join("existing.bin");
    std::fs::write(&existing, b"stale local").unwrap();
    download(&remote, &existing).unwrap();
    assert_eq!(sha(&existing), sha(&s.join("src1.bin")));
    assert!(parts_of("big.bin").is_empty());
    std::fs::remove_dir_all(&s).ok();
}

#[test]
#[ignore]
fn it_download_small_both_cases() {
    let s = scratch("dl");
    let remote = dir().join("small.txt");
    upload(&remote, b"remote text").unwrap();
    let new = s.join("new.txt");
    assert_eq!(download(&remote, &new).unwrap(), Written::default());
    assert_eq!(std::fs::read(&new).unwrap(), b"remote text");
    std::fs::write(&new, b"old local").unwrap();
    download(&remote, &new).unwrap();
    assert_eq!(std::fs::read(&new).unwrap(), b"remote text");
    assert!(download(&dir().join("absent.txt"), &s.join("x.txt")).is_err());
    assert!(!s.join("x.txt").exists());
    std::fs::remove_dir_all(&s).ok();
}

#[test]
#[ignore]
fn it_abort_during_temp_transfer_keeps_original() {
    for attempt in 0..3 {
        let t = dir().join(format!("abort1-{attempt}.txt"));
        upload(&t, b"orig").unwrap();
        let mut r = KillAfter { data: pattern(20 * 1024 * 1024, 5), pos: 0, at: 5 * 1024 * 1024, done: false };
        let res = upload_from(&t, &mut r);
        println!("IT abort1 attempt {attempt}: {res:?}");
        if res.is_ok() {
            continue;
        }
        assert_eq!(read_remote(&t), b"orig");
        println!("IT abort1 leftovers on server: {:?}", parts());
        return;
    }
    panic!("INCONCLUSIVE: the break never happened in 3 attempts");
}

#[test]
#[ignore]
fn it_abort_during_in_place_copy_keeps_full_temp() {
    for attempt in 0..3 {
        let t = dir().join(format!("abort2-{attempt}.txt"));
        upload(&t, b"orig").unwrap();
        let full = pattern(20 * 1024 * 1024, 7);
        let target = t.clone();
        let watcher = std::thread::spawn(move || {
            let end = std::time::Instant::now() + std::time::Duration::from_secs(30);
            while std::time::Instant::now() < end {
                let sz = ssh::with_session(&fresh(), &cfg(), Retry::Never, |sess| {
                    Ok(sess.sftp().map_err(|e| e.to_string())?.stat(&target).ok().and_then(|s| s.size))
                })
                .ok()
                .flatten();
                if matches!(sz, Some(s) if s >= 1024 * 1024 && s < 20 * 1024 * 1024) {
                    kill_session();
                    return true;
                }
            }
            false
        });
        let res = upload(&t, &full);
        let caught = watcher.join().unwrap();
        println!("IT abort2 attempt {attempt}: caught={caught} res={:?}", res.as_ref().map(|_| "ok").map_err(|e| e.chars().take(120).collect::<String>()));
        if !caught || res.is_ok() {
            continue;
        }
        let e = res.unwrap_err();
        assert!(e.starts_with("INPLACE_PARTIAL\t"), "{e}");
        let tmp = PathBuf::from(e.split('\t').nth(1).unwrap());
        let s = scratch("abort2");
        download(&tmp, &s.join("tmp.bin")).unwrap();
        std::fs::write(s.join("full.bin"), &full).unwrap();
        assert_eq!(sha(&s.join("tmp.bin")), sha(&s.join("full.bin")));
        println!("IT abort2: kept temp {} with full content, target size {:?}", tmp.display(), stat(&t).size);
        std::fs::remove_dir_all(&s).ok();
        return;
    }
    panic!("INCONCLUSIVE: the break never happened in 3 attempts");
}

fn remote_sha(p: &Path, s: &Path) -> String {
    let local = s.join("probe.bin");
    download(p, &local).unwrap();
    sha(&local)
}

#[test]
#[ignore]
fn it_create_over_existing_gives_conflict_and_keeps_sha() {
    let s = scratch("conflict");
    let t = dir().join("exists.bin");
    upload(&t, &pattern(1024 * 1024, 3)).unwrap();
    let before = remote_sha(&t, &s);
    let e = upload_opts(&t, &mut std::io::Cursor::new(pattern(1024 * 1024, 4)), CREATE).unwrap_err();
    assert_eq!(e, "CONFLICT");
    assert_eq!(remote_sha(&t, &s), before);
    assert!(parts_of("exists.bin").is_empty());
    std::fs::remove_dir_all(&s).ok();
}

struct AppearOnRename<'a> {
    inner: SftpFs<'a>,
    sftp: &'a ssh2::Sftp,
    target: PathBuf,
}

impl atomic::RemoteFs for AppearOnRename<'_> {
    fn create_tmp(&self, p: &Path, m: u32) -> Result<Box<dyn atomic::Sink>, atomic::FsErr> {
        self.inner.create_tmp(p, m)
    }
    fn open_trunc(&self, p: &Path) -> Result<Box<dyn atomic::Sink>, atomic::FsErr> {
        self.inner.open_trunc(p)
    }
    fn open_read(&self, p: &Path) -> Result<Box<dyn Read>, atomic::FsErr> {
        self.inner.open_read(p)
    }
    fn rename(&self, from: &Path, to: &Path) -> Result<(), String> {
        self.sftp.create(&self.target).unwrap().write_all(b"theirs").unwrap();
        self.inner.rename(from, to)
    }
    fn unlink(&self, p: &Path) -> Result<(), String> {
        self.inner.unlink(p)
    }
    fn kind(&self, p: &Path) -> atomic::Kind {
        self.inner.kind(p)
    }
}

#[test]
#[ignore]
fn it_create_target_appearing_before_rename_gives_conflict() {
    let t = dir().join("race.txt");
    let res = ssh::with_session(&fresh(), &cfg(), Retry::Never, |sess| {
        let sftp = sess.sftp().map_err(|e| e.to_string())?;
        sftp.unlink(&t).ok();
        let fs = AppearOnRename { inner: SftpFs(&sftp), sftp: &sftp, target: t.clone() };
        atomic::write_remote(&fs, &t, &mut std::io::Cursor::new(&b"mine"[..]), CREATE)
    });
    assert_eq!(res.unwrap_err(), "CONFLICT");
    assert_eq!(read_remote(&t), b"theirs");
    assert!(parts_of("race.txt").is_empty());
}

#[test]
#[ignore]
fn it_need_direct_in_unwritable_directory_keeps_target() {
    let s = scratch("direct");
    let t = dir().join("ro").join("locked.txt");
    let before = remote_sha(&t, &s);
    let e = upload_opts(&t, &mut std::io::Cursor::new(&b"new content"[..]), REPLACE).unwrap_err();
    assert_eq!(e, "NEED_DIRECT");
    assert_eq!(remote_sha(&t, &s), before);
    let allow = atomic::Opts { mode: atomic::WriteMode::Replace, allow_direct: true };
    let w = upload_opts(&t, &mut std::io::Cursor::new(&b"new content"[..]), allow).unwrap();
    assert!(w.direct);
    assert_eq!(read_remote(&t), b"new content");
    let c = upload_opts(&dir().join("ro").join("fresh.txt"), &mut std::io::Cursor::new(&b"x"[..]), CREATE).unwrap_err();
    assert!(c.to_lowercase().contains("permission denied"), "{c}");
    std::fs::remove_dir_all(&s).ok();
}
