use crate::atomic::hex;
use crate::fsops::{self, Fail, Node, Tree};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::path::Path;

const CHUNK: usize = 256 * 1024;
pub const ERR_NOT_FILE: &str = "NOT_FILE";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHash {
    pub path: String,
    pub sha256: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HashItem {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub struct Planned {
    pub rel: String,
    pub full: String,
    pub size: Result<u64, String>,
}

pub fn full_path(t: &dyn Tree, base: &str, rel: &str) -> String {
    rel.split('/').filter(|c| !c.is_empty()).fold(base.to_string(), |p, c| t.join(&p, c))
}

pub fn plan(t: &dyn Tree, local: bool, dir: &str, name: &str, rels: &[String], cancel: &dyn Fn() -> bool) -> Result<Vec<Planned>, String> {
    fsops::valid_dir(local, dir)?;
    fsops::valid_name(local, name)?;
    for r in rels {
        if !r.is_empty() {
            for c in r.split('/') {
                fsops::valid_name(local, c)?;
            }
        }
    }
    let base = t.join(dir, name);
    let mut out = Vec::with_capacity(rels.len());
    for rel in rels {
        if cancel() {
            return Err(fsops::ERR_CANCELLED.into());
        }
        let full = full_path(t, &base, rel);
        let size = match t.lstat(&full) {
            Ok(m) if m.node == Node::File => Ok(m.size),
            Ok(_) => Err(ERR_NOT_FILE.to_string()),
            Err(Fail::Missing(_)) => Err(fsops::ERR_NOT_FOUND.to_string()),
            Err(f) => Err(f.msg().to_string()),
        };
        out.push(Planned { rel: rel.clone(), full, size });
    }
    Ok(out)
}

pub fn hash_reader(r: &mut dyn Read, cancel: &dyn Fn() -> bool, on: &mut dyn FnMut(u64)) -> io::Result<Option<String>> {
    let mut h = Sha256::new();
    let mut buf = vec![0u8; CHUNK];
    loop {
        if cancel() {
            return Ok(None);
        }
        let k = match r.read(&mut buf) {
            Ok(0) => break,
            Ok(k) => k,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        h.update(&buf[..k]);
        on(k as u64);
    }
    Ok(Some(hex(&h.finalize())))
}

pub fn total(planned: &[Planned]) -> u64 {
    planned.iter().filter_map(|p| p.size.as_ref().ok()).sum()
}

pub type Opener<'a> = dyn Fn(&str) -> io::Result<Box<dyn Read + 'a>> + 'a;

pub fn hash_planned<'a>(
    planned: &[Planned],
    known: &dyn Fn(&str) -> Option<String>,
    open: &Opener<'a>,
    cancel: &dyn Fn() -> bool,
    done: &mut u64,
    progress: &dyn Fn(u64, &str),
) -> Result<Vec<HashItem>, String> {
    let mut out = Vec::with_capacity(planned.len());
    for p in planned {
        if cancel() {
            return Err(fsops::ERR_CANCELLED.into());
        }
        let size = match &p.size {
            Ok(s) => *s,
            Err(e) => {
                out.push(HashItem { path: p.rel.clone(), sha256: None, error: Some(e.clone()) });
                continue;
            }
        };
        if let Some(sha) = known(&p.full) {
            *done += size;
            progress(*done, &p.rel);
            out.push(HashItem { path: p.rel.clone(), sha256: Some(sha), error: None });
            continue;
        }
        let start = *done;
        let mut r = match open(&p.full) {
            Ok(r) => r,
            Err(e) => {
                out.push(HashItem { path: p.rel.clone(), sha256: None, error: Some(e.to_string()) });
                *done = start + size;
                continue;
            }
        };
        let mut seen = 0u64;
        let mut last = 0u64;
        let got = hash_reader(&mut *r, cancel, &mut |k| {
            seen += k;
            if seen - last >= 4 * 1024 * 1024 {
                last = seen;
                progress(start + seen.min(size), &p.rel);
            }
        });
        *done = start + size;
        match got {
            Ok(None) => return Err(fsops::ERR_CANCELLED.into()),
            Ok(Some(sha)) => {
                progress(*done, &p.rel);
                out.push(HashItem { path: p.rel.clone(), sha256: Some(sha), error: None });
            }
            Err(e) => out.push(HashItem { path: p.rel.clone(), sha256: None, error: Some(e.to_string()) }),
        }
    }
    Ok(out)
}

fn unescape(s: &str) -> Option<String> {
    let mut out = String::with_capacity(s.len());
    let mut it = s.chars();
    while let Some(c) = it.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        match it.next()? {
            '\\' => out.push('\\'),
            'n' => out.push('\n'),
            'r' => out.push('\r'),
            _ => return None,
        }
    }
    Some(out)
}

pub fn parse_sha256sum(out: &str) -> Vec<(String, String)> {
    let mut res = Vec::new();
    for line in out.split('\n') {
        let (escaped, line) = match line.strip_prefix('\\') {
            Some(rest) => (true, rest),
            None => (false, line),
        };
        if line.len() < 66 || !line.is_char_boundary(64) {
            continue;
        }
        let (h, rest) = line.split_at(64);
        if !h.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let path = match rest.strip_prefix(" *").or_else(|| rest.strip_prefix("  ")) {
            Some(p) => p,
            None => continue,
        };
        let path = if escaped {
            match unescape(path) {
                Some(p) => p,
                None => continue,
            }
        } else {
            path.to_string()
        };
        res.push((path, h.to_ascii_lowercase()));
    }
    res
}

pub fn batches(planned: &[Planned], max_files: usize, max_bytes: u64) -> Vec<Vec<usize>> {
    let mut out: Vec<Vec<usize>> = Vec::new();
    let mut cur: Vec<usize> = Vec::new();
    let mut bytes = 0u64;
    for (i, p) in planned.iter().enumerate() {
        let size = match &p.size {
            Ok(s) => *s,
            Err(_) => continue,
        };
        if p.full.contains('\0') {
            continue;
        }
        if !cur.is_empty() && (cur.len() >= max_files || bytes + size > max_bytes) {
            out.push(std::mem::take(&mut cur));
            bytes = 0;
        }
        cur.push(i);
        bytes += size;
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

const BATCH_FILES: usize = 64;
const BATCH_BYTES: u64 = 128 << 20;

const EXEC_MIN_RATE: u64 = 10 << 20;

const EXEC_TICK: std::time::Duration = std::time::Duration::from_millis(50);

pub(crate) fn exec_sha256(sess: &ssh2::Session, paths: &[&str], bytes: u64, stop: &dyn Fn() -> bool) -> Result<Vec<(String, String)>, String> {
    let budget = std::time::Duration::from_millis(crate::ssh::SESSION_TIMEOUT_MS as u64 + bytes / EXEC_MIN_RATE * 1000);
    let deadline = std::time::Instant::now() + budget;
    let mut ch = sess.channel_session().map_err(|e| e.to_string())?;
    ch.exec("env LC_ALL=C xargs -0 sha256sum -b --").map_err(|e| e.to_string())?;
    let mut input = Vec::new();
    for p in paths {
        input.extend_from_slice(p.as_bytes());
        input.push(0);
    }
    ch.write_all(&input).map_err(|e| e.to_string())?;
    ch.send_eof().map_err(|e| e.to_string())?;
    sess.set_blocking(false);
    let mut out = Vec::new();
    let mut buf = [0u8; 16 * 1024];
    let read = loop {
        if stop() {
            break Err(fsops::ERR_CANCELLED.to_string());
        }
        match ch.read(&mut buf) {
            Ok(0) if ch.eof() => break Ok(()),
            Ok(0) => std::thread::sleep(EXEC_TICK),
            Ok(k) => out.extend_from_slice(&buf[..k]),
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                if std::time::Instant::now() >= deadline {
                    break Err(e.to_string());
                }
                std::thread::sleep(EXEC_TICK);
            }
            Err(e) => break Err(e.to_string()),
        }
    };
    if read.is_err() {
        let _ = ch.close();
        drop(ch);
        sess.set_blocking(true);
        return Err(read.unwrap_err());
    }
    sess.set_blocking(true);
    let _ = ch.wait_close();
    Ok(parse_sha256sum(&String::from_utf8_lossy(&out)))
}

pub fn remote_hash(
    sess: &ssh2::Session,
    dir: &str,
    name: &str,
    paths: &[String],
    use_exec: bool,
    stop: &dyn Fn() -> bool,
    emit: &dyn Fn(u64, u64, &str),
) -> Result<(Vec<HashItem>, usize), String> {
    let sftp = sess.sftp().map_err(|e| e.to_string())?;
    let planned = plan(&fsops::RemoteTree(&sftp), false, dir, name, paths, stop)?;
    let all = total(&planned);
    let mut known: HashMap<String, String> = HashMap::new();
    let mut remote_done = 0u64;
    if use_exec {
        for batch in batches(&planned, BATCH_FILES, BATCH_BYTES) {
            if stop() {
                return Err(fsops::ERR_CANCELLED.into());
            }
            let want: Vec<&str> = batch.iter().map(|&i| planned[i].full.as_str()).collect();
            let bytes = batch.iter().filter_map(|&i| planned[i].size.as_ref().ok()).sum::<u64>();
            let found = match exec_sha256(sess, &want, bytes, stop) {
                Ok(f) => f,
                Err(e) if e == fsops::ERR_CANCELLED => return Err(e),
                Err(_) => break,
            };
            let got = accept(&want, found);
            if got.is_empty() {
                break;
            }
            known.extend(got);
            remote_done += bytes;
            emit(remote_done, all, &planned[*batch.last().unwrap_or(&0)].rel);
        }
    }
    let via_exec = known.len();
    let open = |p: &str| -> io::Result<Box<dyn Read + '_>> { sftp.open(Path::new(p)).map(|f| Box::new(f) as Box<dyn Read>).map_err(io::Error::other) };
    let mut done = 0u64;
    let items = hash_planned(&planned, &|f| known.get(f).cloned(), &open, stop, &mut done, &|d, n| emit(d, all, n))?;
    Ok((items, via_exec))
}

pub fn accept(want: &[&str], found: Vec<(String, String)>) -> HashMap<String, String> {
    let mut seen: HashMap<String, usize> = HashMap::new();
    for (p, _) in &found {
        *seen.entry(p.clone()).or_default() += 1;
    }
    found.into_iter().filter(|(p, _)| seen[p] == 1 && want.contains(&p.as_str())).collect()
}

pub fn local_hash(dir: &str, name: &str, paths: &[String], stop: &dyn Fn() -> bool, emit: &dyn Fn(u64, u64, &str)) -> Result<Vec<HashItem>, String> {
    let planned = plan(&fsops::LocalFs, true, dir, name, paths, stop)?;
    let all = total(&planned);
    let open = |p: &str| -> io::Result<Box<dyn Read>> { std::fs::File::open(p).map(|f| Box::new(f) as Box<dyn Read>) };
    let mut done = 0u64;
    hash_planned(&planned, &|_| None, &open, stop, &mut done, &|d, n| emit(d, all, n))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fsops::LocalFs;
    use std::cell::Cell;
    use std::path::PathBuf;

    fn tmpdir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("nimbus-hash-{}-{}", name, std::process::id()));
        std::fs::remove_dir_all(&d).ok();
        std::fs::create_dir_all(&d).unwrap();
        std::fs::canonicalize(&d).unwrap()
    }

    fn s(p: &std::path::Path) -> String {
        p.to_string_lossy().into_owned()
    }

    fn sha(b: &[u8]) -> String {
        hex(&Sha256::digest(b))
    }

    fn open_local(p: &str) -> io::Result<Box<dyn Read>> {
        std::fs::File::open(p).map(|f| Box::new(f) as Box<dyn Read>)
    }

    fn run(d: &PathBuf, name: &str, rels: &[&str], cancel: &dyn Fn() -> bool) -> Result<Vec<HashItem>, String> {
        let rels: Vec<String> = rels.iter().map(|r| r.to_string()).collect();
        let p = plan(&LocalFs, true, &s(d), name, &rels, &|| false)?;
        let mut done = 0;
        hash_planned(&p, &|_| None, &open_local, cancel, &mut done, &|_, _| {})
    }

    #[test]
    fn hashes_a_single_file_and_nested_files() {
        let d = tmpdir("tree");
        std::fs::write(d.join("f"), b"hello").unwrap();
        std::fs::create_dir_all(d.join("t/a")).unwrap();
        std::fs::write(d.join("t/a/x"), vec![7u8; 600_000]).unwrap();
        std::fs::write(d.join("t/y"), b"").unwrap();
        let one = run(&d, "f", &[""], &|| false).unwrap();
        assert_eq!(one, vec![HashItem { path: "".into(), sha256: Some(sha(b"hello")), error: None }]);
        let many = run(&d, "t", &["a/x", "y"], &|| false).unwrap();
        assert_eq!(many[0].sha256.as_deref(), Some(sha(&vec![7u8; 600_000]).as_str()));
        assert_eq!(many[1].sha256.as_deref(), Some(sha(b"").as_str()));
    }

    #[test]
    fn missing_files_and_folders_are_reported_not_hashed() {
        let d = tmpdir("miss");
        std::fs::create_dir_all(d.join("t/sub")).unwrap();
        let r = run(&d, "t", &["gone", "sub"], &|| false).unwrap();
        assert_eq!(r[0].error.as_deref(), Some(fsops::ERR_NOT_FOUND));
        assert_eq!(r[1].error.as_deref(), Some(ERR_NOT_FILE));
        assert!(r.iter().all(|x| x.sha256.is_none()));
    }

    #[cfg(unix)]
    #[test]
    fn links_are_not_followed() {
        let d = tmpdir("link");
        std::fs::create_dir_all(d.join("t")).unwrap();
        std::fs::write(d.join("real"), b"x").unwrap();
        std::os::unix::fs::symlink(d.join("real"), d.join("t/l")).unwrap();
        let r = run(&d, "t", &["l"], &|| false).unwrap();
        assert_eq!(r[0].error.as_deref(), Some(ERR_NOT_FILE));
    }

    #[test]
    fn escaping_paths_are_refused() {
        let d = tmpdir("esc");
        std::fs::create_dir_all(d.join("t")).unwrap();
        for bad in ["../x", "a/../../x", "a//b", "./x", "/etc/passwd"] {
            assert!(run(&d, "t", &[bad], &|| false).is_err(), "{bad}");
        }
    }

    #[test]
    fn cancel_stops_inside_a_large_file() {
        let d = tmpdir("cancel");
        std::fs::write(d.join("big"), vec![1u8; 4 * CHUNK]).unwrap();
        let reads = Cell::new(0);
        let r = run(&d, "big", &[""], &|| {
            reads.set(reads.get() + 1);
            reads.get() > 2
        });
        assert_eq!(r.unwrap_err(), fsops::ERR_CANCELLED);
    }

    #[test]
    fn progress_reaches_the_total() {
        let d = tmpdir("prog");
        std::fs::create_dir_all(d.join("t")).unwrap();
        std::fs::write(d.join("t/a"), vec![0u8; 9 * 1024 * 1024]).unwrap();
        std::fs::write(d.join("t/b"), b"12345").unwrap();
        let rels = vec!["a".to_string(), "b".to_string()];
        let p = plan(&LocalFs, true, &s(&d), "t", &rels, &|| false).unwrap();
        let last = Cell::new(0u64);
        let calls = Cell::new(0);
        let mut done = 0;
        hash_planned(&p, &|_| None, &open_local, &|| false, &mut done, &|n, _| {
            assert!(n >= last.get());
            last.set(n);
            calls.set(calls.get() + 1);
        })
        .unwrap();
        assert_eq!(last.get(), total(&p));
        assert!(calls.get() >= 3);
    }

    #[test]
    fn known_hashes_skip_reading() {
        let d = tmpdir("known");
        std::fs::write(d.join("f"), b"abc").unwrap();
        let p = plan(&LocalFs, true, &s(&d), "f", &["".to_string()], &|| false).unwrap();
        let mut done = 0;
        let r = hash_planned(&p, &|_| Some("feed".into()), &|_| Err(io::Error::other("no")), &|| false, &mut done, &|_, _| {}).unwrap();
        assert_eq!(r[0].sha256.as_deref(), Some("feed"));
    }

    #[test]
    fn parses_plain_binary_and_escaped_lines() {
        let h = "a".repeat(64);
        let g = "B".repeat(64);
        let out = format!("{h} */srv/a b\n{g}  /srv/c\n\\{h} */srv/new\\nline\\\\x\nnoise line\n{h} /srv/bad\n");
        let r = parse_sha256sum(&out);
        assert_eq!(
            r,
            vec![
                ("/srv/a b".to_string(), h.clone()),
                ("/srv/c".to_string(), "b".repeat(64)),
                ("/srv/new\nline\\x".to_string(), h.clone()),
            ]
        );
    }

    #[test]
    fn written_hash_matches_the_final_contents() {
        use crate::atomic::{write_local, Opts, WriteMode};
        let d = tmpdir("written");
        let t = d.join("f");
        let hashed = Opts { mode: WriteMode::Create, allow_direct: false, hash: true };
        let w = write_local(&t, &mut &b"first"[..], hashed).unwrap();
        assert_eq!(w.sha256.as_deref(), Some(sha(b"first").as_str()));
        let w = write_local(&t, &mut &b"second!"[..], Opts { mode: WriteMode::Replace, ..hashed }).unwrap();
        assert_eq!(w.sha256.as_deref(), Some(sha(b"second!").as_str()));
        assert_eq!(std::fs::read(&t).unwrap(), b"second!");
        let plain = write_local(&d.join("g"), &mut &b"x"[..], Opts { hash: false, ..hashed }).unwrap();
        assert_eq!(plain.sha256, None);
    }

    #[test]
    fn a_path_reported_twice_or_unasked_is_not_trusted() {
        let h = "a".repeat(64);
        let g = "b".repeat(64);
        let got = accept(&["/d/x", "/d/y"], vec![("/d/x".into(), h.clone()), ("/d/y".into(), h.clone()), ("/d/y".into(), g.clone()), ("/d/z".into(), g)]);
        assert_eq!(got.len(), 1);
        assert_eq!(got.get("/d/x"), Some(&h));
    }

    #[test]
    fn plan_can_be_cancelled() {
        let d = tmpdir("plancancel");
        std::fs::create_dir_all(d.join("t")).unwrap();
        let rels: Vec<String> = (0..10).map(|i| format!("f{i}")).collect();
        let n = Cell::new(0);
        let r = plan(&LocalFs, true, &s(&d), "t", &rels, &|| {
            n.set(n.get() + 1);
            n.get() > 3
        });
        assert_eq!(r.err().as_deref(), Some(fsops::ERR_CANCELLED));
    }

    #[test]
    fn batches_respect_count_and_size() {
        let p: Vec<Planned> = (0..5)
            .map(|i| Planned { rel: i.to_string(), full: format!("/x/{i}"), size: if i == 2 { Err("NOT_FOUND".into()) } else { Ok(10) } })
            .collect();
        assert_eq!(batches(&p, 2, 1000), vec![vec![0, 1], vec![3, 4]]);
        assert_eq!(batches(&p, 10, 15), vec![vec![0], vec![1], vec![3], vec![4]]);
    }
}
