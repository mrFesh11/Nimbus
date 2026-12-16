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

const REPLACE: atomic::Opts = atomic::Opts { mode: atomic::WriteMode::Replace, allow_direct: false, hash: false };
const CREATE: atomic::Opts = atomic::Opts { mode: atomic::WriteMode::Create, allow_direct: false, hash: false };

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
    fn is_link(&self, p: &Path) -> Result<bool, String> {
        self.inner.is_link(p)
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
    let allow = atomic::Opts { mode: atomic::WriteMode::Replace, allow_direct: true, hash: false };
    let w = upload_opts(&t, &mut std::io::Cursor::new(&b"new content"[..]), allow).unwrap();
    assert!(w.direct);
    assert_eq!(read_remote(&t), b"new content");
    let c = upload_opts(&dir().join("ro").join("fresh.txt"), &mut std::io::Cursor::new(&b"x"[..]), CREATE).unwrap_err();
    assert!(c.to_lowercase().contains("permission denied"), "{c}");
    std::fs::remove_dir_all(&s).ok();
}

fn on_tree<T>(f: impl Fn(&crate::fsops::RemoteTree) -> Result<T, String>) -> Result<T, String> {
    ssh::with_session(&fresh(), &cfg(), Retry::Never, |sess| {
        let sftp = sess.sftp().map_err(|e| e.to_string())?;
        f(&crate::fsops::RemoteTree(&sftp))
    })
}

fn at(name: &str) -> String {
    dir().join(name).to_string_lossy().into_owned()
}

fn dstr() -> String {
    dir().to_string_lossy().into_owned()
}

fn tgt(name: &str, ftype: &str) -> crate::fsops::Target {
    crate::fsops::Target { name: name.into(), ftype: ftype.into(), recursive: true, expect: None, manifest: None }
}

fn remove(parent: &str, items: &[crate::fsops::Target]) -> Result<crate::fsops::RemoveReport, String> {
    on_tree(|t| {
        crate::fsops::remove_all(t, false, parent, items, &std::sync::atomic::AtomicBool::new(false), &|_| {})
    })
}

fn symlink(target: &str, link: &Path) {
    ssh::with_session(&fresh(), &cfg(), Retry::Never, |sess| {
        let sftp = sess.sftp().map_err(|e| e.to_string())?;
        sftp.symlink(Path::new(target), link).map_err(|e| e.to_string())
    })
    .unwrap();
}

fn in_container(script: &str) {
    let st = Command::new("docker")
        .args(["exec", "-u", &env("NIMBUS_IT_USER"), &env("NIMBUS_IT_CONTAINER"), "sh", "-c", script])
        .status()
        .unwrap();
    assert!(st.success(), "container script failed: {script}");
}

fn host_dir() -> String {
    std::env::var("NIMBUS_IT_HOSTDIR").unwrap_or_else(|_| dstr())
}

fn exists_remote(name: &str) -> bool {
    names().iter().any(|n| n == name)
}

#[test]
#[ignore]
fn it_fsops_mkdir_create_rename_copy_move_delete_file() {
    use crate::fsops;
    let base = "fs1 папка";
    let b = at(base);
    on_tree(|t| fsops::make_dir(t, &dstr(), base)).unwrap();
    assert_eq!(on_tree(|t| fsops::make_dir(t, &dstr(), base)).unwrap_err(), "CONFLICT");
    on_tree(|t| fsops::create_file(t, &b, "новый файл.txt")).unwrap();
    assert_eq!(on_tree(|t| fsops::create_file(t, &b, "новый файл.txt")).unwrap_err(), "CONFLICT");
    assert_eq!(on_tree(|t| fsops::make_dir(t, &b, "новый файл.txt")).unwrap_err(), "CONFLICT");
    assert_eq!(stat(&dir().join(base).join("новый файл.txt")).size, Some(0));
    upload(&dir().join(base).join("a.txt"), b"hello").unwrap();

    on_tree(|t| fsops::move_item(t, &b, "a.txt", &b, "b.txt")).unwrap();
    assert!(!names().iter().any(|n| n == "a.txt"));
    assert_eq!(read_remote(&dir().join(base).join("b.txt")), b"hello");
    assert_eq!(on_tree(|t| fsops::move_item(t, &b, "b.txt", &b, "новый файл.txt")).unwrap_err(), "CONFLICT");
    assert_eq!(read_remote(&dir().join(base).join("b.txt")), b"hello");
    assert_eq!(on_tree(|t| fsops::move_item(t, &b, "ghost", &b, "x")).unwrap_err(), "NOT_FOUND");

    on_tree(|t| fsops::make_dir(t, &b, "copy")).unwrap();
    let bc = format!("{b}/copy");
    let flag = std::sync::atomic::AtomicBool::new(false);
    let create = atomic::Opts { mode: atomic::WriteMode::Create, allow_direct: false, hash: false };
    let r = on_tree(|t| fsops::copy_item(t, &b, "b.txt", &bc, "b.txt", create, &flag, &|_| {})).unwrap();
    assert_eq!(r.count, 1);
    assert_eq!(read_remote(&dir().join(base).join("copy/b.txt")), b"hello");
    assert_eq!(on_tree(|t| fsops::copy_item(t, &b, "b.txt", &bc, "b.txt", create, &flag, &|_| {})).unwrap_err(), "CONFLICT");

    assert_eq!(on_tree(|t| fsops::move_item(t, &b, "copy", &bc, "copy")).unwrap_err(), "INSIDE_SELF");
    assert_eq!(on_tree(|t| fsops::move_item(t, &b, "copy", &format!("{bc}/deeper"), "x")).unwrap_err(), "INSIDE_SELF");
    assert_eq!(on_tree(|t| fsops::copy_item(t, &b, "copy", &bc, "again", create, &flag, &|_| {})).unwrap_err(), "INSIDE_SELF");

    symlink("b.txt", &dir().join(base).join("copy/ln"));
    let r = on_tree(|t| fsops::copy_item(t, &b, "copy", &b, "copy2", create, &flag, &|_| {})).unwrap();
    assert_eq!(r.count, 1);
    assert_eq!(r.skipped.len(), 1);
    assert_eq!(read_remote(&dir().join(base).join("copy2/b.txt")), b"hello");

    on_tree(|t| fsops::move_item(t, &b, "b.txt", &bc, "moved.txt")).unwrap();
    assert_eq!(read_remote(&dir().join(base).join("copy/moved.txt")), b"hello");

    assert!(parts().iter().all(|p| p.contains("abort")), "{:?}", parts());
    let r = remove(&b, &[tgt("новый файл.txt", "file")]).unwrap();
    assert_eq!(r.items[0].status, crate::fsops::Status::Removed);
    let r = remove(&dstr(), &[tgt(base, "dir")]).unwrap();
    assert_eq!(r.items[0].status, crate::fsops::Status::Removed, "{:?}", r.items[0]);
    assert!(!exists_remote(base));
}

#[test]
#[ignore]
fn it_fsops_remove_link_keeps_target_and_nonempty_tree_goes() {
    use crate::fsops::Status;
    let outside = "fs2-outside";
    on_tree(|t| crate::fsops::make_dir(t, &dstr(), outside)).unwrap();
    upload(&dir().join(outside).join("precious.txt"), b"precious").unwrap();
    let tree = "fs2-tree";
    on_tree(|t| crate::fsops::make_dir(t, &dstr(), tree)).unwrap();
    on_tree(|t| crate::fsops::make_dir(t, &at(tree), "inner")).unwrap();
    upload(&dir().join(tree).join("inner/deep.txt"), b"deep").unwrap();
    upload(&dir().join(tree).join("top.txt"), b"top").unwrap();
    symlink(&at(outside), &dir().join(tree).join("dirlink"));
    symlink("top.txt", &dir().join(tree).join("filelink"));
    symlink("nowhere", &dir().join(tree).join("dangling"));

    let r = remove(&at(tree), &[tgt("dirlink", "dir")]).unwrap();
    assert_eq!(r.items[0].status, Status::Changed);
    assert_eq!(read_remote(&dir().join(outside).join("precious.txt")), b"precious");
    let r = remove(&at(tree), &[tgt("top.txt", "dir")]).unwrap();
    assert_eq!(r.items[0].status, Status::Changed);
    assert_eq!(read_remote(&dir().join(tree).join("top.txt")), b"top");

    let r = remove(&at(tree), &[tgt("filelink", "link")]).unwrap();
    assert_eq!(r.items[0].status, Status::Removed);
    assert_eq!(read_remote(&dir().join(tree).join("top.txt")), b"top");

    let r = remove(&dstr(), &[tgt(tree, "dir")]).unwrap();
    println!("IT remove tree: {:?}", r.items[0]);
    assert_eq!(r.items[0].status, Status::Removed);
    assert!(r.removed >= 6);
    assert!(!exists_remote(tree));
    assert_eq!(read_remote(&dir().join(outside).join("precious.txt")), b"precious");
    let r = remove(&dstr(), &[tgt(outside, "dir")]).unwrap();
    assert_eq!(r.items[0].status, Status::Removed);
}

#[test]
#[ignore]
fn it_fsops_denied_child_gives_partial_with_left_list() {
    use crate::fsops::Status;
    let before = names();
    assert!(before.iter().any(|n| n == "denied"), "seed has no denied/ tree");
    let r = remove(&dstr(), &[tgt("denied", "dir")]).unwrap();
    let it = &r.items[0];
    println!("IT denied: {it:?}");
    assert_eq!(it.status, Status::Partial);
    assert_eq!(it.code.as_deref(), Some("DENIED"));
    assert!(it.left.iter().any(|l| l.ends_with("denied/keep/inner.txt")));
    assert!(it.left.iter().any(|l| l.ends_with("denied/keep")) && it.left.iter().any(|l| l.ends_with("/denied")));
    assert!(it.removed >= 1);
    assert_eq!(read_remote(&dir().join("denied/keep/inner.txt")), b"old\n");
    assert!(!parts().iter().any(|p| p.contains("mine")));
}

#[test]
#[ignore]
fn it_fsops_denied_single_file_is_failed_not_partial() {
    use crate::fsops::Status;
    let r = remove(&at("ro"), &[tgt("locked.txt", "file")]).unwrap();
    println!("IT denied file: {:?}", r.items[0]);
    assert_eq!(r.items[0].status, Status::Failed);
    assert_eq!(r.items[0].code.as_deref(), Some("DENIED"));
    assert_eq!(r.items[0].left.len(), 1);
    assert!(exists_remote("ro"));
}

#[test]
#[ignore]
fn it_fsops_root_and_dotdot_are_refused_before_any_action() {
    let before = names();
    for (parent, items) in [
        ("/", vec![]),
        ("/", vec![tgt("..", "dir")]),
        ("/", vec![tgt("", "dir")]),
        ("/", vec![tgt(".", "dir")]),
        (&format!("{}/..", dstr()), vec![tgt("x", "file")]),
        (&format!("{}/sub/../", dstr()), vec![tgt("x", "file")]),
        ("relative", vec![tgt("x", "file")]),
    ] {
        assert_eq!(remove(parent, &items).unwrap_err(), "PATH_INVALID", "{parent} {items:?}");
    }
    assert_eq!(remove(&dstr(), &[tgt("a/b", "file")]).unwrap_err(), "PATH_INVALID");
    assert_eq!(remove(&dstr(), &[tgt("a\0b", "file")]).unwrap_err(), "PATH_INVALID");
    assert_eq!(names(), before);
}

#[test]
#[ignore]
fn it_fsops_connection_drop_during_big_tree_removal_is_unknown_without_retry() {
    use crate::fsops::Status;
    for attempt in 0..3 {
        let big = format!("big{attempt}");
        let after = format!("after{attempt}.txt");
        let hd = host_dir();
        in_container(&format!(
            "cd '{hd}' && rm -rf '{big}' && mkdir '{big}' && cd '{big}' && for d in $(seq 1 30); do mkdir d$d; for f in $(seq 1 100); do echo x > d$d/f$f; done; done && cd .. && echo keep > '{after}'"
        ));
        let total_before = names().len();
        let calls = std::cell::Cell::new(0);
        let killed = std::cell::Cell::new(false);
        let items = [tgt(&big, "dir"), tgt(&after, "file")];
        let res = ssh::with_session(&fresh(), &cfg(), Retry::Never, |sess| {
            calls.set(calls.get() + 1);
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            crate::fsops::remove_all(&crate::fsops::RemoteTree(&sftp), false, &dstr(), &items, &std::sync::atomic::AtomicBool::new(false), &|_| {
                if !killed.replace(true) {
                    kill_session();
                    std::thread::sleep(std::time::Duration::from_millis(300));
                }
            })
        });
        let r = res.unwrap();
        println!("IT drop attempt {attempt}: {:?} / {:?} (calls {})", r.items[0].status, r.items[1].status, calls.get());
        assert_eq!(calls.get(), 1, "the operation must not be retried");
        if r.items[0].status != Status::Unknown {
            in_container(&format!("rm -rf '{hd}/{big}' '{hd}/{after}'"));
            continue;
        }
        assert!(r.unknown);
        assert_eq!(r.items[1].status, Status::NotStarted);
        assert!(r.items[0].left.is_empty());
        assert!(exists_remote(&after), "the second item must be untouched");
        assert!(exists_remote(&big), "the tree is partially removed, not gone");
        assert!(names().len() <= total_before);
        let left = ssh::with_session(&fresh(), &cfg(), Retry::Never, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            Ok(sftp.readdir(&dir().join(&big)).map_err(|e| e.to_string())?.len())
        })
        .unwrap();
        println!("IT drop: {left} of 30 subfolders still present");
        in_container(&format!("rm -rf '{hd}/{big}' '{hd}/{after}'"));
        return;
    }
    panic!("INCONCLUSIVE: the break never happened in 3 attempts");
}

#[test]
#[ignore]
fn it_fsops_expected_state_keeps_a_remote_file_changed_after_the_snapshot() {
    use crate::fsops::{Expect, Status, Target};
    let hd = host_dir();
    in_container(&format!("cd '{hd}' && rm -rf ex1 ex2 && echo 0123456789 > ex1 && echo 0123456789 > ex2"));
    let snap = |n: &str| {
        let m = on_tree(|t| crate::fsops::Tree::lstat(t, &at(n)).map_err(|f| f.msg().to_string())).unwrap();
        Expect { size: m.size, mtime: m.mtime, mtime_ns: None }
    };
    let (e1, e2) = (snap("ex1"), snap("ex2"));
    in_container(&format!("cd '{hd}' && echo appended-by-someone-else >> ex1"));
    let items = [Target { expect: Some(e1), ..tgt("ex1", "file") }, Target { expect: Some(e2), ..tgt("ex2", "file") }];
    let r = remove(&dstr(), &items).unwrap();
    assert_eq!(r.items[0].status, Status::Changed);
    assert_eq!(r.items[0].code.as_deref(), Some("CHANGED"));
    assert_eq!(r.items[1].status, Status::Removed);
    assert!(exists_remote("ex1"));
    assert!(!exists_remote("ex2"));
    in_container(&format!("rm -rf '{hd}/ex1' '{hd}/ex2'"));
}

#[test]
#[ignore]
fn it_fsops_manifest_keeps_a_remote_folder_that_got_a_new_file() {
    use crate::fsops::{Status, Target};
    let hd = host_dir();
    in_container(&format!("cd '{hd}' && rm -rf mf1 && mkdir -p mf1/sub && echo a > mf1/a && echo b > mf1/sub/b"));
    let manifest = on_tree(|t| crate::fsops::tree_manifest(t, false, &dstr(), "mf1")).unwrap();
    assert_eq!(manifest.iter().map(|e| e.path.as_str()).collect::<Vec<_>>(), ["a", "sub", "sub/b"]);
    in_container(&format!("cd '{hd}' && echo c > mf1/sub/new"));
    let items = [Target { manifest: Some(manifest), ..tgt("mf1", "dir") }];
    let r = remove(&dstr(), &items).unwrap();
    assert_eq!(r.items[0].status, Status::Changed);
    assert!(exists_remote("mf1"));
    assert!(on_tree(|t| crate::fsops::Tree::lstat(t, &at("mf1/sub/new")).map_err(|f| f.msg().to_string())).is_ok());
    in_container(&format!("rm -rf '{hd}/mf1'"));
}

#[test]
#[ignore]
fn it_fsops_cancel_by_op_id_stops_the_queue() {
    use crate::fsops::Status;
    let hd = host_dir();
    in_container(&format!("cd '{hd}' && rm -rf cx1 cx2 && mkdir cx1 cx2 && for f in $(seq 1 60); do echo x > cx1/f$f; done"));
    let (flag, _g) = crate::fsops::begin("it-cancel-1").unwrap();
    let items = [tgt("cx1", "dir"), tgt("cx2", "dir")];
    let r = on_tree(|t| {
        crate::fsops::remove_all(t, false, &dstr(), &items, &flag, &|_| {
            crate::fsops::cancel("it-cancel-1");
        })
    })
    .unwrap();
    assert!(r.cancelled);
    assert_eq!(r.items[0].status, Status::Partial);
    assert_eq!(r.items[1].status, Status::Cancelled);
    assert!(exists_remote("cx2") && exists_remote("cx1"));
    assert!(r.items[0].left.iter().any(|l| l.ends_with("/cx1")));
    in_container(&format!("rm -rf '{hd}/cx1' '{hd}/cx2'"));
}

#[test]
#[ignore]
fn it_fsops_cyrillic_name_roundtrip_by_sha256() {
    use crate::fsops;
    let s = scratch("cyr");
    let name = "отчёт за май (копия).txt";
    let src = s.join(name);
    std::fs::write(&src, pattern(300 * 1024, 77)).unwrap();
    let remote = dir().join(name);
    upload_from(&remote, &mut std::fs::File::open(&src).unwrap()).unwrap();
    let back1 = s.join("back1");
    std::fs::create_dir_all(&back1).unwrap();
    download(&remote, &back1.join(name)).unwrap();
    assert_eq!(sha(&src), sha(&back1.join(name)));

    let flag = std::sync::atomic::AtomicBool::new(false);
    let create = atomic::Opts { mode: atomic::WriteMode::Create, allow_direct: false, hash: false };
    on_tree(|t| fsops::copy_item(t, &dstr(), name, &dstr(), "отчёт за май (копия) 2.txt", create, &flag, &|_| {})).unwrap();
    on_tree(|t| fsops::move_item(t, &dstr(), "отчёт за май (копия) 2.txt", &dstr(), "итог 'финал' $x.txt")).unwrap();
    let back2 = s.join("back2.txt");
    download(&dir().join("итог 'финал' $x.txt"), &back2).unwrap();
    println!("IT cyr: {} == {}", sha(&src), sha(&back2));
    assert_eq!(sha(&src), sha(&back2));
    let r = remove(&dstr(), &[tgt(name, "file"), tgt("итог 'финал' $x.txt", "file")]).unwrap();
    assert!(r.items.iter().all(|i| i.status == crate::fsops::Status::Removed));
    assert!(parts().iter().all(|p| p.contains("abort")), "{:?}", parts());
    std::fs::remove_dir_all(&s).ok();
}

#[test]
#[ignore]
fn it_first_list_time_and_owner_wait() {
    let owners: ssh::OwnersMap = Arc::new(Mutex::new(HashMap::new()));
    let controls = fresh();
    let c = cfg();
    let key = ssh::pool_key(&c);
    let path = dstr();
    let t0 = std::time::Instant::now();
    let first = ssh::with_session(&controls, &c, Retry::Safe, |sess| crate::list_remote(&owners, sess, &key, &path)).unwrap();
    let d1 = t0.elapsed();
    let t1 = std::time::Instant::now();
    let second = ssh::with_session(&controls, &c, Retry::Safe, |sess| crate::list_remote(&owners, sess, &key, &path)).unwrap();
    let d2 = t1.elapsed();
    let resolved = owners.lock().unwrap().get(&key).map(|m| m.len()).unwrap_or(0);
    println!("IT first sftp_list: {d1:?} ({} entries), second: {d2:?} ({} entries), owner names resolved: {resolved}", first.len(), second.len());
    assert!(d1 < std::time::Duration::from_secs(8), "first list too slow: {d1:?}");
    assert!(d2 < std::time::Duration::from_secs(2), "cached list too slow: {d2:?}");
}

#[test]
#[ignore]
fn it_list_does_not_touch_probe_files() {
    let hd = host_dir();
    in_container(&format!(
        "cd '{hd}' && rm -f .nimbus-probe-1-abcdefgh .nimbus-probe-zzzzzzzz-abcdefgh keep-old.txt && t=$(date -d @$(($(date +%s)-7200)) +%Y%m%d%H%M.%S) && touch -t $t .nimbus-probe-1-abcdefgh keep-old.txt && touch .nimbus-probe-zzzzzzzz-abcdefgh"
    ));
    let owners: ssh::OwnersMap = Arc::new(Mutex::new(HashMap::new()));
    let c = cfg();
    let key = ssh::pool_key(&c);
    let path = dstr();
    let listed: Vec<String> = ssh::with_session(&fresh(), &c, Retry::Safe, |sess| crate::list_remote(&owners, sess, &key, &path)).unwrap().into_iter().map(|e| e.name).collect();
    for n in [".nimbus-probe-1-abcdefgh", ".nimbus-probe-zzzzzzzz-abcdefgh", "keep-old.txt"] {
        assert!(listed.iter().any(|x| x == n), "{n} hidden: {listed:?}");
    }
    let after = names();
    for n in [".nimbus-probe-1-abcdefgh", ".nimbus-probe-zzzzzzzz-abcdefgh", "keep-old.txt"] {
        assert!(after.iter().any(|x| x == n), "{n} deleted");
    }
    in_container(&format!("cd '{hd}' && rm -f .nimbus-probe-1-abcdefgh .nimbus-probe-zzzzzzzz-abcdefgh keep-old.txt"));
}

#[test]
#[ignore]
fn it_fsops_copy_replace_over_hardlink_keeps_data_and_refuses_links() {
    use crate::fsops;
    let hd = host_dir();
    in_container(&format!(
        "cd '{hd}' && rm -rf rp && mkdir rp && echo payload > rp/a && ln rp/a rp/b && echo real > rp/real && ln -s real rp/lnk && mkdir -p rp/dir/in && ln -s dir rp/alias"
    ));
    let rp = at("rp");
    let flag = std::sync::atomic::AtomicBool::new(false);
    let replace = atomic::Opts { mode: atomic::WriteMode::Replace, allow_direct: false, hash: false };
    let create = atomic::Opts { mode: atomic::WriteMode::Create, allow_direct: false, hash: false };
    let r = on_tree(|t| fsops::copy_item(t, &rp, "a", &rp, "b", replace, &flag, &|_| {}));
    println!("IT hardlink copy: {r:?}");
    assert!(r.is_ok() || r.as_ref().unwrap_err() == "SAME_FILE");
    assert_eq!(read_remote(&dir().join("rp/a")), b"payload\n");
    assert_eq!(read_remote(&dir().join("rp/b")), b"payload\n");
    assert!(parts().iter().all(|p| p.contains("abort")) && !names().iter().any(|n| n.ends_with(".part") && n.contains("rp")));
    let e = on_tree(|t| fsops::copy_item(t, &rp, "a", &rp, "lnk", replace, &flag, &|_| {})).unwrap_err();
    assert_eq!(e, "CONFLICT");
    assert_eq!(read_remote(&dir().join("rp/real")), b"real\n");
    let aliased = format!("{rp}/alias");
    assert_eq!(on_tree(|t| fsops::copy_item(t, &rp, "dir", &aliased, "x", create, &flag, &|_| {})).unwrap_err(), "INSIDE_SELF");
    assert_eq!(on_tree(|t| fsops::move_item(t, &rp, "dir", &aliased, "x")).unwrap_err(), "INSIDE_SELF");
    assert_eq!(on_tree(|t| fsops::move_item(t, &rp, "dir", &format!("{rp}/dir/in"), "x")).unwrap_err(), "INSIDE_SELF");
    let r = remove(&rp, &[tgt("alias", "nondir"), tgt("dir", "nondir")]).unwrap();
    assert_eq!(r.items[0].status, crate::fsops::Status::Removed);
    assert_eq!(r.items[1].status, crate::fsops::Status::Changed);
    assert!(exists_remote("rp"));
    let r = remove(&dstr(), &[tgt("rp", "dir")]).unwrap();
    assert_eq!(r.items[0].status, crate::fsops::Status::Removed, "{:?}", r.items[0]);
}

#[test]
#[ignore]
fn it_fsops_non_utf8_name_is_failed_not_success() {
    use crate::fsops::Status;
    let hd = host_dir();
    in_container(&format!("cd '{hd}' && rm -rf nu && mkdir nu && echo x > nu/ok && printf 'y' > \"nu/bad$(printf '\\377')\""));
    let r = remove(&dstr(), &[tgt("nu", "dir")]).unwrap();
    println!("IT non-utf8: {:?}", r.items[0]);
    assert_eq!(r.items[0].status, Status::Failed);
    assert_eq!(r.items[0].code.as_deref(), Some("NAME_NOT_UTF8"));
    assert!(exists_remote("nu"));
    assert_eq!(remove(&dstr(), &[tgt("nu\u{FFFD}", "dir")]).unwrap_err(), "NAME_NOT_UTF8");
    in_container(&format!("rm -rf '{hd}/nu'"));
}

#[test]
#[ignore]
fn it_fsops_non_recursive_dir_is_removed_only_when_empty() {
    use crate::fsops::{Status, Target};
    on_tree(|t| crate::fsops::make_dir(t, &dstr(), "nr-full")).unwrap();
    upload(&dir().join("nr-full").join("f.txt"), b"keep").unwrap();
    on_tree(|t| crate::fsops::make_dir(t, &dstr(), "nr-empty")).unwrap();
    let flat = |n: &str| Target { name: n.into(), ftype: "dir".into(), recursive: false, expect: None, manifest: None };
    let r = remove(&dstr(), &[flat("nr-full"), flat("nr-empty")]).unwrap();
    assert_eq!(r.items[0].status, Status::NotEmpty);
    assert_eq!(r.items[1].status, Status::Removed);
    assert!(exists_remote("nr-full") && !exists_remote("nr-empty"));
    assert_eq!(read_remote(&dir().join("nr-full").join("f.txt")), b"keep");
    let r = remove(&dstr(), &[tgt("nr-full", "dir")]).unwrap();
    assert_eq!(r.items[0].status, Status::Removed);
    assert!(!exists_remote("nr-full"));
}

#[test]
#[ignore]
fn it_stat_follows_links_and_the_open_handle_carries_the_stamp() {
    use crate::fsops::{stat_path, Node};
    upload(&dir().join("st-real.txt"), b"12345").unwrap();
    symlink("st-real.txt", &dir().join("st-link.txt"));
    symlink("st-nowhere.txt", &dir().join("st-dangling.txt"));
    let owner = |_: Option<u32>| String::new();
    let link = dir().join("st-link.txt").to_string_lossy().into_owned();
    let dang = dir().join("st-dangling.txt").to_string_lossy().into_owned();
    let (plain, follow, gone) = on_tree(|t| {
        Ok((
            stat_path(t, false, &link, false, &owner)?,
            stat_path(t, false, &link, true, &owner)?,
            stat_path(t, false, &dang, true, &owner)?,
        ))
    })
    .unwrap();
    assert_eq!(plain.ftype, Node::Link);
    assert_eq!((follow.ftype, follow.size), (Node::File, 5));
    assert!(follow.mtime > 0);
    assert!(gone.error.is_some());
    let (st, read) = ssh::with_session(&fresh(), &cfg(), Retry::Never, |sess| {
        let sftp = sess.sftp().map_err(|e| e.to_string())?;
        let mut f = sftp.open(Path::new(&link)).map_err(|e| e.to_string())?;
        let st = f.stat().map_err(|e| e.to_string())?;
        let mut buf = Vec::new();
        f.read_to_end(&mut buf).map_err(|e| e.to_string())?;
        let r = crate::fsops::decode_stamped(buf, st.mtime, 0, st.size)?;
        Ok((st, r))
    })
    .unwrap();
    assert_eq!(st.size, Some(5));
    assert_eq!((read.text.as_str(), read.mtime, read.size), ("12345", Some(follow.mtime), Some(5)));
    in_container(&format!("cd '{}' && rm -f st-real.txt st-link.txt st-dangling.txt", host_dir()));
}

fn sha_of(b: &[u8]) -> String {
    use sha2::Digest;
    crate::atomic::hex(&sha2::Sha256::digest(b))
}

fn sftponly() -> bool {
    env("NIMBUS_IT_USER") == "sftponly"
}

fn rhash(name: &str, paths: &[&str], exec: bool, stop: &dyn Fn() -> bool) -> Result<(Vec<crate::hashing::HashItem>, usize), String> {
    let paths: Vec<String> = paths.iter().map(|s| s.to_string()).collect();
    ssh::with_session(&fresh(), &cfg(), Retry::Never, |sess| crate::hashing::remote_hash(sess, &dstr(), name, &paths, exec, stop, &|_, _, _| {}))
}

const HASHED: atomic::Opts = atomic::Opts { mode: atomic::WriteMode::Create, allow_direct: false, hash: true };

fn same_size_edit(name: &str) {
    in_container(&format!(
        "cd '{}' && cp -p '{name}' .hs-ref && printf Z | dd of='{name}' bs=1 seek=100 conv=notrunc 2>/dev/null && touch -r .hs-ref '{name}' && rm .hs-ref",
        host_dir()
    ));
}

#[test]
#[ignore]
fn it_hash_upload_stream_matches_the_remote_copy_both_ways() {
    let data = pattern(3 * 1024 * 1024 + 17, 9);
    let w = upload_opts(&dir().join("hs-up.bin"), &mut std::io::Cursor::new(data.clone()), HASHED).unwrap();
    assert_eq!(w.sha256.as_deref(), Some(sha_of(&data).as_str()));
    let (a, via) = rhash("hs-up.bin", &[""], true, &|| false).unwrap();
    assert_eq!(a[0].sha256, w.sha256);
    assert_eq!(via, if sftponly() { 0 } else { 1 });
    let (b, via) = rhash("hs-up.bin", &[""], false, &|| false).unwrap();
    assert_eq!((b[0].sha256.clone(), via), (w.sha256.clone(), 0));
    let w2 = upload_opts(&dir().join("hs-up.bin"), &mut std::io::Cursor::new(b"replaced".to_vec()), REPLACE).unwrap();
    assert_eq!(w2.sha256, None);
    in_container(&format!("cd '{}' && rm -f hs-up.bin", host_dir()));
}

#[test]
#[ignore]
fn it_hash_sees_a_same_size_change_with_restored_mtime() {
    let data = pattern(512 * 1024, 3);
    let w = upload_opts(&dir().join("hs-same.bin"), &mut std::io::Cursor::new(data.clone()), HASHED).unwrap();
    let before = stat(&dir().join("hs-same.bin"));
    same_size_edit("hs-same.bin");
    let after = stat(&dir().join("hs-same.bin"));
    assert_eq!((before.size, before.mtime), (after.size, after.mtime));
    for exec in [true, false] {
        let (r, _) = rhash("hs-same.bin", &[""], exec, &|| false).unwrap();
        assert!(r[0].sha256.is_some());
        assert_ne!(r[0].sha256, w.sha256, "exec={exec}");
    }
    in_container(&format!("cd '{}' && rm -f hs-same.bin", host_dir()));
}

#[test]
#[ignore]
fn it_hash_download_stream_matches_the_local_copy() {
    let data = pattern(2 * 1024 * 1024 + 5, 11);
    upload(&dir().join("hs-down.bin"), &data).unwrap();
    let s = scratch("hs-down");
    let local = s.join("hs-down.bin");
    let w = ssh::with_session(&fresh(), &cfg(), Retry::Safe, |sess| {
        let sftp = sess.sftp().map_err(|e| e.to_string())?;
        let mut src = sftp.open(&dir().join("hs-down.bin")).map_err(|e| e.to_string())?;
        atomic::write_local(&local, &mut src, HASHED)
    })
    .unwrap();
    assert_eq!(w.sha256.as_deref(), Some(sha_of(&data).as_str()));
    let ls = s.to_string_lossy().into_owned();
    let first = crate::hashing::local_hash(&ls, "hs-down.bin", &["".into()], &|| false, &|_, _, _| {}).unwrap();
    assert_eq!(first[0].sha256, w.sha256);
    let mtime = std::fs::metadata(&local).unwrap().modified().unwrap();
    {
        let mut f = std::fs::OpenOptions::new().write(true).open(&local).unwrap();
        use std::io::Seek;
        f.seek(std::io::SeekFrom::Start(100)).unwrap();
        f.write_all(b"Z").unwrap();
        f.set_modified(mtime).unwrap();
    }
    assert_eq!(std::fs::metadata(&local).unwrap().modified().unwrap(), mtime);
    let again = crate::hashing::local_hash(&ls, "hs-down.bin", &["".into()], &|| false, &|_, _, _| {}).unwrap();
    assert_ne!(again[0].sha256, w.sha256);
    std::fs::remove_dir_all(&s).ok();
    in_container(&format!("cd '{}' && rm -f hs-down.bin", host_dir()));
}

#[test]
#[ignore]
fn it_hash_nested_folder_odd_names_links_and_missing() {
    in_container(&format!(
        "cd '{}' && rm -rf hs-tree && mkdir -p hs-tree/a && printf one > hs-tree/a/x && printf two > 'hs-tree/sp ace' && n=$(printf 'new\\nline') && printf three > \"hs-tree/$n\" && ln -s x hs-tree/a/l",
        host_dir()
    ));
    let (r, via) = rhash("hs-tree", &["a/x", "sp ace", "new\nline", "a/l", "gone"], true, &|| false).unwrap();
    assert_eq!(r[0].sha256.as_deref(), Some(sha_of(b"one").as_str()));
    assert_eq!(r[1].sha256.as_deref(), Some(sha_of(b"two").as_str()));
    assert_eq!(r[2].sha256.as_deref(), Some(sha_of(b"three").as_str()));
    assert_eq!(r[3].error.as_deref(), Some(crate::hashing::ERR_NOT_FILE));
    assert_eq!(r[4].error.as_deref(), Some(crate::fsops::ERR_NOT_FOUND));
    if !sftponly() {
        assert!(via >= 2, "exec hashed {via}");
    }
    println!("nested: exec hashed {via} of 3 files");
    assert!(rhash("hs-tree", &["../hs-tree/a/x"], true, &|| false).is_err());
    in_container(&format!("cd '{}' && rm -rf hs-tree", host_dir()));
}

#[test]
#[ignore]
fn it_hash_cancel_stops_both_paths() {
    upload(&dir().join("hs-big.bin"), &pattern(64 * 1024 * 1024, 5)).unwrap();
    let n = std::cell::Cell::new(0);
    let err = rhash("hs-big.bin", &[""], false, &|| {
        n.set(n.get() + 1);
        n.get() > 20
    })
    .unwrap_err();
    assert_eq!(err, crate::fsops::ERR_CANCELLED);
    assert_eq!(rhash("hs-big.bin", &[""], true, &|| true).unwrap_err(), crate::fsops::ERR_CANCELLED);
    in_container(&format!("cd '{}' && rm -f hs-big.bin", host_dir()));
}

#[test]
#[ignore]
fn it_hash_connection_loss_gives_no_hash() {
    upload(&dir().join("hs-lost.bin"), &pattern(256 * 1024 * 1024, 7)).unwrap();
    let want = {
        let (r, _) = rhash("hs-lost.bin", &[""], false, &|| false).unwrap();
        r[0].sha256.clone()
    };
    let t = std::time::Instant::now();
    let killer = std::thread::spawn(|| {
        std::thread::sleep(std::time::Duration::from_millis(150));
        kill_session();
    });
    let got = rhash("hs-lost.bin", &[""], false, &|| false);
    killer.join().unwrap();
    println!("connection loss after {:?}: {:?}", t.elapsed(), got.as_ref().map(|r| r.0[0].clone()));
    match got {
        Err(_) => {}
        Ok((r, _)) => {
            assert!(r[0].sha256.is_none() || r[0].sha256 != want || t.elapsed() < std::time::Duration::from_millis(150));
        }
    }
    in_container(&format!("cd '{}' && rm -f hs-lost.bin", host_dir()));
}

#[test]
#[ignore]
fn it_hash_exec_large_file() {
    let mb: u64 = std::env::var("NIMBUS_IT_PERF_MB").ok().and_then(|v| v.parse().ok()).unwrap_or(1024);
    in_container(&format!("cd '{}' && head -c {} /dev/urandom > hs-x.bin", host_dir(), mb << 20));
    let p = format!("{}/hs-x.bin", dstr());
    let t = std::time::Instant::now();
    let r = ssh::with_session(&fresh(), &cfg(), Retry::Never, |sess| Ok(crate::hashing::exec_sha256(sess, &[p.as_str()], mb << 20, &|| false)));
    println!("EXEC {mb} MB: {:?} in {:?}", r, t.elapsed());
    if sftponly() {
        assert!(matches!(r, Ok(Ok(ref v)) if v.is_empty()) || matches!(r, Ok(Err(_))), "sftp-only exec must give no hash");
        assert!(t.elapsed() < std::time::Duration::from_secs(25));
        in_container(&format!("cd '{}' && rm -f hs-x.bin", host_dir()));
        return;
    }
    assert!(matches!(r, Ok(Ok(ref v)) if v.len() == 1), "exec gave no hash");
    let t = std::time::Instant::now();
    if mb < 512 {
        in_container(&format!("cd '{}' && rm -f hs-x.bin", host_dir()));
        return;
    }
    let r = ssh::with_session(&fresh(), &cfg(), Retry::Never, |sess| {
        let c = crate::hashing::exec_sha256(sess, &[p.as_str()], mb << 20, &|| t.elapsed() > std::time::Duration::from_secs(2));
        let took = t.elapsed();
        let after = sess.sftp().map_err(|e| e.to_string())?.stat(Path::new(&p)).map(|s| s.size).map_err(|e| e.to_string());
        let again = crate::hashing::exec_sha256(sess, &[p.as_str()], mb << 20, &|| false).map(|v| v.len());
        Ok((c, took, after, again))
    })
    .unwrap();
    println!("EXEC cancel after 2s: {:?} in {:?}; session after: stat {:?}, exec again {:?}", r.0, r.1, r.2, r.3);
    assert_eq!(r.0, Err(crate::fsops::ERR_CANCELLED.to_string()));
    assert!(r.1 < std::time::Duration::from_secs(4));
    assert_eq!(r.2, Ok(Some(mb << 20)));
    assert_eq!(r.3, Ok(1));
    in_container(&format!("cd '{}' && rm -f hs-x.bin", host_dir()));
}

#[test]
#[ignore]
fn it_hash_perf() {
    let mb = |b: u64, d: std::time::Duration| format!("{:.0} MB/s", b as f64 / 1048576.0 / d.as_secs_f64());
    let s = scratch("hs-perf");
    let big = s.join("big.bin");
    let size: u64 = std::env::var("NIMBUS_IT_PERF_MB").ok().and_then(|v| v.parse().ok()).unwrap_or(1024) * 1024 * 1024;
    {
        let mut f = std::fs::File::create(&big).unwrap();
        let chunk = pattern(8 * 1024 * 1024, 13);
        let mut left = size;
        while left > 0 {
            let k = left.min(chunk.len() as u64) as usize;
            f.write_all(&chunk[..k]).unwrap();
            left -= k as u64;
        }
    }
    for (label, o) in [("upload", REPLACE), ("upload+sha", atomic::Opts { hash: true, ..REPLACE })] {
        let mut f = std::fs::File::open(&big).unwrap();
        let t = std::time::Instant::now();
        upload_opts(&dir().join("hs-perf.bin"), &mut f, o).unwrap();
        println!("PERF {label}: {}", mb(size, t.elapsed()));
    }
    for exec in [true, false] {
        let t = std::time::Instant::now();
        let (r, via) = rhash("hs-perf.bin", &[""], exec, &|| false).unwrap();
        assert!(r[0].sha256.is_some());
        println!("PERF remote hash exec={exec} via={via}: {} ({:?})", mb(size, t.elapsed()), t.elapsed());
    }
    for (label, o) in [("download", REPLACE), ("download+sha", atomic::Opts { hash: true, ..REPLACE })] {
        let t = std::time::Instant::now();
        ssh::with_session(&fresh(), &cfg(), Retry::Safe, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            let mut src = sftp.open(&dir().join("hs-perf.bin")).map_err(|e| e.to_string())?;
            atomic::write_local(&s.join("back.bin"), &mut src, o)
        })
        .unwrap();
        println!("PERF {label}: {}", mb(size, t.elapsed()));
    }
    let t = std::time::Instant::now();
    crate::hashing::local_hash(&s.to_string_lossy(), "back.bin", &["".into()], &|| false, &|_, _, _| {}).unwrap();
    println!("PERF local hash: {}", mb(size, t.elapsed()));
    let files: usize = std::env::var("NIMBUS_IT_PERF_FILES").ok().and_then(|v| v.parse().ok()).unwrap_or(5000);
    in_container(&format!(
        "cd '{}' && rm -rf hs-many && mkdir -p hs-many && i=0; while [ $i -lt {files} ]; do d=hs-many/d$((i % 50)); mkdir -p $d; head -c 16384 /dev/urandom > $d/f$i; i=$((i+1)); done",
        host_dir()
    ));
    let rels: Vec<String> = (0..files).map(|i| format!("d{}/f{i}", i % 50)).collect();
    let refs: Vec<&str> = rels.iter().map(|s| s.as_str()).collect();
    for exec in [true, false] {
        let t = std::time::Instant::now();
        let (r, via) = rhash("hs-many", &refs, exec, &|| false).unwrap();
        assert!(r.iter().all(|x| x.sha256.is_some()));
        println!("PERF {files} files x 16 KB remote hash exec={exec} via={via}: {:?}", t.elapsed());
    }
    let t = std::time::Instant::now();
    let m = on_tree(|tr| crate::fsops::tree_manifest(tr, false, &dstr(), "hs-many")).unwrap();
    println!("PERF {files} files manifest: {:?} ({} entries)", t.elapsed(), m.len());
    std::fs::remove_dir_all(&s).ok();
    in_container(&format!("cd '{}' && rm -rf hs-many hs-perf.bin", host_dir()));
}
