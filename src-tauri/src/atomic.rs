use rand::RngCore;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

pub const ERR_DIR: &str = "DIR_EXISTS";
pub const ERR_NO_EXEC: &str = "INPLACE_UNAVAILABLE";
pub const ERR_PARTIAL: &str = "INPLACE_PARTIAL";
const NAME_MAX: usize = 255;
const TMP_FIXED: usize = 1 + 8 + 8 + 5;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Written {
    Normal,
    Direct,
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

pub fn shell_quote(p: &Path) -> String {
    format!("'{}'", p.to_string_lossy().replace('\'', r"'\''"))
}

fn open_tmp_local(p: &Path) -> io::Result<std::fs::File> {
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    o.open(p)
}

pub fn write_local(target: &Path, src: &mut dyn Read) -> Result<Written, String> {
    write_local_with(target, src, &open_tmp_local)
}

pub fn write_local_with(
    target: &Path,
    src: &mut dyn Read,
    make_tmp: &dyn Fn(&Path) -> io::Result<std::fs::File>,
) -> Result<Written, String> {
    let exists = std::fs::symlink_metadata(target).is_ok();
    let meta = std::fs::metadata(target);
    if let Ok(m) = &meta {
        if m.is_dir() {
            return Err(ERR_DIR.into());
        }
    }
    if exists && meta.is_err() {
        return direct_local(target, src);
    }
    let tmp = tmp_name(target);
    let mut tf = match make_tmp(&tmp) {
        Ok(f) => f,
        Err(e) => {
            if exists {
                return direct_local(target, src);
            }
            return Err(e.to_string());
        }
    };
    let copied = io::copy(src, &mut tf).and_then(|_| tf.sync_all());
    drop(tf);
    if let Err(e) = copied {
        std::fs::remove_file(&tmp).ok();
        return Err(e.to_string());
    }
    if !exists {
        if let Err(e) = std::fs::rename(&tmp, target) {
            std::fs::remove_file(&tmp).ok();
            return Err(e.to_string());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(target, std::fs::Permissions::from_mode(0o644)).ok();
        }
        return Ok(Written::Normal);
    }
    let res = (|| -> io::Result<()> {
        let mut from = std::fs::File::open(&tmp)?;
        let mut to = std::fs::OpenOptions::new().write(true).truncate(true).open(target)?;
        io::copy(&mut from, &mut to)?;
        to.sync_all()
    })();
    std::fs::remove_file(&tmp).ok();
    res.map(|_| Written::Normal).map_err(|e| format!("{ERR_PARTIAL}\t{e}"))
}

fn direct_local(target: &Path, src: &mut dyn Read) -> Result<Written, String> {
    let mut f = std::fs::File::create(target).map_err(|e| e.to_string())?;
    io::copy(src, &mut f).map_err(|e| format!("{ERR_PARTIAL}\t{e}"))?;
    Ok(Written::Direct)
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Missing,
    File,
    Dir,
}

pub trait RemoteFs {
    fn create_tmp(&self, p: &Path) -> Result<Box<dyn Write>, String>;
    fn create_plain(&self, p: &Path) -> Result<Box<dyn Write>, String>;
    fn rename(&self, from: &Path, to: &Path) -> Result<(), String>;
    fn unlink(&self, p: &Path) -> Result<(), String>;
    fn kind(&self, p: &Path) -> Kind;
    fn set_mode(&self, p: &Path, mode: u32);
    fn exec(&self, cmd: &str) -> Result<i32, String>;
}

pub fn write_remote(fs: &dyn RemoteFs, target: &Path, src: &mut dyn Read) -> Result<Written, String> {
    let kind = fs.kind(target);
    if kind == Kind::Dir {
        return Err(ERR_DIR.into());
    }
    let tmp = tmp_name(target);
    let mut dst = match fs.create_tmp(&tmp) {
        Ok(d) => d,
        Err(e) => {
            if kind == Kind::File {
                let mut d = fs.create_plain(target)?;
                io::copy(src, &mut d).map_err(|e| format!("{ERR_PARTIAL}\t{e}"))?;
                d.flush().map_err(|e| e.to_string())?;
                return Ok(Written::Direct);
            }
            return Err(e);
        }
    };
    let copied = io::copy(src, &mut dst).and_then(|_| dst.flush());
    drop(dst);
    if let Err(e) = copied {
        fs.unlink(&tmp).ok();
        return Err(e.to_string());
    }
    if kind == Kind::Missing {
        if let Err(e) = fs.rename(&tmp, target) {
            fs.unlink(&tmp).ok();
            return Err(e);
        }
        fs.set_mode(target, 0o644);
        return Ok(Written::Normal);
    }
    let cmd = format!("cat -- {} > {} && rm -f -- {}", shell_quote(&tmp), shell_quote(target), shell_quote(&tmp));
    match fs.exec(&cmd) {
        Ok(0) => Ok(Written::Normal),
        Ok(code) => {
            fs.unlink(&tmp).ok();
            Err(format!("{ERR_PARTIAL}\texit {code}"))
        }
        Err(e) => {
            fs.unlink(&tmp).ok();
            Err(format!("{ERR_NO_EXEC}\t{e}"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::{HashMap, HashSet};
    use std::rc::Rc;

    fn tmpdir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("nimbus-atomic-{}-{}", name, std::process::id()));
        std::fs::remove_dir_all(&d).ok();
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    struct Cut(usize);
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
            .filter(|n| n.contains(".nimbus-") && n.ends_with(".part") && n.starts_with('.'))
            .collect()
    }

    #[test]
    fn tmp_name_shape_and_length() {
        let n = tmp_name(Path::new("/d/report.txt"));
        let s = n.file_name().unwrap().to_string_lossy().into_owned();
        assert!(s.starts_with(".report.txt.nimbus-") && s.ends_with(".part"));
        assert_ne!(n, tmp_name(Path::new("/d/report.txt")));
        let long = "я".repeat(200);
        let n = tmp_name(&Path::new("/d").join(&long));
        assert!(n.file_name().unwrap().len() <= 255);
        let ascii = "a".repeat(255);
        assert!(tmp_name(&Path::new("/d").join(&ascii)).file_name().unwrap().len() <= 255);
    }

    #[test]
    fn quoting_escapes_single_quotes() {
        assert_eq!(shell_quote(Path::new("/a b/it's")), r#"'/a b/it'\''s'"#);
    }

    #[test]
    fn local_new_file_gets_default_mode_and_no_temp() {
        let d = tmpdir("new");
        let t = d.join("fresh.txt");
        assert_eq!(write_local(&t, &mut &b"abc"[..]).unwrap(), Written::Normal);
        assert_eq!(std::fs::read_to_string(&t).unwrap(), "abc");
        assert!(leftovers(&d).is_empty());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&t).unwrap().permissions().mode() & 0o777, 0o644);
        }
        std::fs::remove_dir_all(&d).ok();
    }

    #[cfg(unix)]
    #[test]
    fn local_existing_file_is_rewritten_in_place() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let d = tmpdir("inplace");
        let t = d.join("run.sh");
        std::fs::write(&t, "old content").unwrap();
        std::fs::set_permissions(&t, std::fs::Permissions::from_mode(0o750)).unwrap();
        let before = std::fs::metadata(&t).unwrap();
        write_local(&t, &mut &b"new"[..]).unwrap();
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
    fn local_without_temp_permission_falls_back_to_direct_write() {
        let d = tmpdir("deny");
        let t = d.join("report.txt");
        std::fs::write(&t, "old").unwrap();
        let deny = |_: &Path| -> io::Result<std::fs::File> { Err(io::Error::from(io::ErrorKind::PermissionDenied)) };
        assert_eq!(write_local_with(&t, &mut &b"new"[..], &deny).unwrap(), Written::Direct);
        assert_eq!(std::fs::read_to_string(&t).unwrap(), "new");
        let missing = d.join("none.txt");
        assert!(write_local_with(&missing, &mut &b"x"[..], &deny).is_err());
        assert!(!missing.exists());
        std::fs::remove_dir_all(&d).ok();
    }

    #[derive(Default)]
    struct Mem {
        files: Rc<RefCell<HashMap<PathBuf, Vec<u8>>>>,
        dirs: HashSet<PathBuf>,
        modes: RefCell<HashMap<PathBuf, u32>>,
        deny_tmp: bool,
        exec_result: Option<Result<i32, String>>,
        cmds: RefCell<Vec<String>>,
    }

    struct MemFile(Rc<RefCell<HashMap<PathBuf, Vec<u8>>>>, PathBuf);
    impl Write for MemFile {
        fn write(&mut self, b: &[u8]) -> io::Result<usize> {
            self.0.borrow_mut().get_mut(&self.1).unwrap().extend_from_slice(b);
            Ok(b.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    impl RemoteFs for Mem {
        fn create_tmp(&self, p: &Path) -> Result<Box<dyn Write>, String> {
            if self.deny_tmp {
                return Err("denied".into());
            }
            if self.files.borrow().contains_key(p) {
                return Err("exists".into());
            }
            self.files.borrow_mut().insert(p.to_path_buf(), Vec::new());
            self.modes.borrow_mut().insert(p.to_path_buf(), 0o600);
            Ok(Box::new(MemFile(self.files.clone(), p.to_path_buf())))
        }
        fn create_plain(&self, p: &Path) -> Result<Box<dyn Write>, String> {
            self.files.borrow_mut().insert(p.to_path_buf(), Vec::new());
            Ok(Box::new(MemFile(self.files.clone(), p.to_path_buf())))
        }
        fn rename(&self, from: &Path, to: &Path) -> Result<(), String> {
            let mut f = self.files.borrow_mut();
            if f.contains_key(to) {
                return Err("exists".into());
            }
            let v = f.remove(from).ok_or("missing")?;
            f.insert(to.to_path_buf(), v);
            let moved = self.modes.borrow_mut().remove(from);
            if let Some(m) = moved {
                self.modes.borrow_mut().insert(to.to_path_buf(), m);
            }
            Ok(())
        }
        fn unlink(&self, p: &Path) -> Result<(), String> {
            self.files.borrow_mut().remove(p).map(|_| ()).ok_or_else(|| "missing".to_string())
        }
        fn kind(&self, p: &Path) -> Kind {
            if self.dirs.contains(p) {
                Kind::Dir
            } else if self.files.borrow().contains_key(p) {
                Kind::File
            } else {
                Kind::Missing
            }
        }
        fn set_mode(&self, p: &Path, m: u32) {
            self.modes.borrow_mut().insert(p.to_path_buf(), m);
        }
        fn exec(&self, cmd: &str) -> Result<i32, String> {
            self.cmds.borrow_mut().push(cmd.to_string());
            let r = self.exec_result.clone().unwrap_or(Ok(0));
            if r == Ok(0) {
                let parts: Vec<&str> = cmd.split('\'').collect();
                let (tmp, target) = (PathBuf::from(parts[1]), PathBuf::from(parts[3]));
                let mut f = self.files.borrow_mut();
                let v = f.remove(&tmp).unwrap();
                f.insert(target, v);
            }
            r
        }
    }

    fn with_file(target: &str, content: &str) -> Mem {
        let m = Mem::default();
        m.files.borrow_mut().insert(PathBuf::from(target), content.as_bytes().to_vec());
        m.modes.borrow_mut().insert(PathBuf::from(target), 0o755);
        m
    }

    #[test]
    fn remote_new_file_is_renamed_and_gets_default_mode() {
        let m = Mem::default();
        assert_eq!(write_remote(&m, Path::new("/r/fresh.txt"), &mut &b"x"[..]).unwrap(), Written::Normal);
        assert_eq!(m.files.borrow()[Path::new("/r/fresh.txt")], b"x");
        assert_eq!(m.files.borrow().len(), 1);
        assert_eq!(m.modes.borrow()[Path::new("/r/fresh.txt")], 0o644);
        assert!(m.cmds.borrow().is_empty());
    }

    #[test]
    fn remote_existing_file_is_rewritten_in_place_through_exec() {
        let m = with_file("/r/a b.txt", "old");
        let mut src = &b"new"[..];
        assert_eq!(write_remote(&m, Path::new("/r/a b.txt"), &mut src).unwrap(), Written::Normal);
        let cmds = m.cmds.borrow();
        assert_eq!(cmds.len(), 1);
        assert!(cmds[0].starts_with("cat -- '/r/.a b.txt.nimbus-"));
        assert!(cmds[0].contains("' > '/r/a b.txt' && rm -f -- '"));
        assert_eq!(m.files.borrow()[Path::new("/r/a b.txt")], b"new");
        assert_eq!(m.files.borrow().len(), 1);
        assert_eq!(m.modes.borrow()[Path::new("/r/a b.txt")], 0o755);
    }

    #[test]
    fn remote_exec_failure_reports_partial_and_removes_temp() {
        let mut m = with_file("/r/a.txt", "old");
        m.exec_result = Some(Ok(1));
        let e = write_remote(&m, Path::new("/r/a.txt"), &mut &b"new"[..]).unwrap_err();
        assert!(e.starts_with(ERR_PARTIAL));
        assert_eq!(m.files.borrow()[Path::new("/r/a.txt")], b"old");
        assert_eq!(m.files.borrow().len(), 1);
    }

    #[test]
    fn remote_missing_exec_keeps_original_and_removes_temp() {
        let mut m = with_file("/r/a.txt", "old");
        m.exec_result = Some(Err("no channel".into()));
        let e = write_remote(&m, Path::new("/r/a.txt"), &mut &b"new"[..]).unwrap_err();
        assert!(e.starts_with(ERR_NO_EXEC));
        assert_eq!(m.files.borrow()[Path::new("/r/a.txt")], b"old");
        assert_eq!(m.files.borrow().len(), 1);
    }

    #[test]
    fn remote_directory_target_is_refused_without_side_effects() {
        let mut m = Mem::default();
        m.dirs.insert(PathBuf::from("/r/d"));
        assert_eq!(write_remote(&m, Path::new("/r/d"), &mut &b"x"[..]).unwrap_err(), ERR_DIR);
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
    fn remote_unwritable_directory_falls_back_to_direct_write() {
        let mut m = with_file("/r/a.txt", "old");
        m.deny_tmp = true;
        assert_eq!(write_remote(&m, Path::new("/r/a.txt"), &mut &b"new"[..]).unwrap(), Written::Direct);
        assert_eq!(m.files.borrow()[Path::new("/r/a.txt")], b"new");
        let mut m = Mem::default();
        m.deny_tmp = true;
        assert!(write_remote(&m, Path::new("/r/b.txt"), &mut &b"x"[..]).is_err());
    }
}
