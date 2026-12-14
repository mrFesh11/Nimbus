use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

pub const PART: &str = ".nimbus-part";
pub const OLD: &str = ".nimbus-old";

fn sibling(p: &Path, suffix: &str) -> PathBuf {
    let mut n = p.file_name().unwrap_or_default().to_os_string();
    n.push(suffix);
    p.with_file_name(n)
}

pub fn write_local(target: &Path, src: &mut dyn Read) -> Result<(), String> {
    let tmp = sibling(target, PART);
    let res = (|| -> io::Result<()> {
        let mut f = std::fs::File::create(&tmp)?;
        io::copy(src, &mut f)?;
        f.sync_all()?;
        drop(f);
        if let Ok(meta) = std::fs::metadata(target) {
            std::fs::set_permissions(&tmp, meta.permissions()).ok();
        }
        std::fs::rename(&tmp, target)
    })();
    if let Err(e) = res {
        std::fs::remove_file(&tmp).ok();
        return Err(e.to_string());
    }
    Ok(())
}

pub trait RemoteFs {
    fn create(&self, p: &Path) -> Result<Box<dyn Write>, String>;
    fn rename(&self, from: &Path, to: &Path, overwrite: bool) -> Result<(), String>;
    fn unlink(&self, p: &Path) -> Result<(), String>;
    fn mode(&self, p: &Path) -> Option<u32>;
    fn set_mode(&self, p: &Path, mode: u32);
}

fn replace_remote(fs: &dyn RemoteFs, tmp: &Path, target: &Path) -> Result<(), String> {
    if fs.rename(tmp, target, true).is_ok() {
        return Ok(());
    }
    if fs.mode(target).is_none() {
        return fs.rename(tmp, target, false);
    }
    let old = sibling(target, OLD);
    fs.unlink(&old).ok();
    fs.rename(target, &old, false)?;
    match fs.rename(tmp, target, false) {
        Ok(()) => {
            fs.unlink(&old).ok();
            Ok(())
        }
        Err(e) => {
            fs.rename(&old, target, false).ok();
            Err(e)
        }
    }
}

pub fn write_remote(fs: &dyn RemoteFs, target: &Path, src: &mut dyn Read) -> Result<(), String> {
    let tmp = sibling(target, PART);
    let copied = (|| -> Result<(), String> {
        let mut dst = fs.create(&tmp)?;
        io::copy(src, &mut dst).map_err(|e| e.to_string())?;
        dst.flush().map_err(|e| e.to_string())
    })();
    if let Err(e) = copied {
        fs.unlink(&tmp).ok();
        return Err(e);
    }
    if let Some(m) = fs.mode(target) {
        fs.set_mode(&tmp, m);
    }
    if let Err(e) = replace_remote(fs, &tmp, target) {
        fs.unlink(&tmp).ok();
        return Err(e);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::rc::Rc;

    fn tmpdir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("nimbus-atomic-{}-{}", name, std::process::id()));
        std::fs::remove_dir_all(&d).ok();
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    struct Broken;
    impl Read for Broken {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if buf.is_empty() {
                return Ok(0);
            }
            buf[0] = b'x';
            Err(io::Error::new(io::ErrorKind::ConnectionReset, "cut"))
        }
    }

    struct Half(usize);
    impl Read for Half {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if self.0 == 0 {
                return Err(io::Error::new(io::ErrorKind::ConnectionReset, "cut"));
            }
            self.0 -= 1;
            buf[0] = b'n';
            Ok(1)
        }
    }

    #[test]
    fn local_write_replaces_and_leaves_no_temp() {
        let d = tmpdir("ok");
        let t = d.join("report.txt");
        std::fs::write(&t, "old").unwrap();
        write_local(&t, &mut &b"new content"[..]).unwrap();
        assert_eq!(std::fs::read_to_string(&t).unwrap(), "new content");
        assert!(!d.join("report.txt.nimbus-part").exists());
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn local_interrupted_write_keeps_original_and_removes_temp() {
        let d = tmpdir("cut");
        let t = d.join("report.txt");
        std::fs::write(&t, "old").unwrap();
        assert!(write_local(&t, &mut Half(3)).is_err());
        assert!(write_local(&t, &mut Broken).is_err());
        assert_eq!(std::fs::read_to_string(&t).unwrap(), "old");
        assert!(!d.join("report.txt.nimbus-part").exists());
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn local_write_creates_new_file() {
        let d = tmpdir("new");
        let t = d.join("fresh.txt");
        write_local(&t, &mut &b"abc"[..]).unwrap();
        assert_eq!(std::fs::read_to_string(&t).unwrap(), "abc");
        std::fs::remove_dir_all(&d).ok();
    }

    #[cfg(unix)]
    #[test]
    fn local_write_keeps_existing_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let d = tmpdir("mode");
        let t = d.join("run.sh");
        std::fs::write(&t, "old").unwrap();
        std::fs::set_permissions(&t, std::fs::Permissions::from_mode(0o750)).unwrap();
        write_local(&t, &mut &b"new"[..]).unwrap();
        assert_eq!(std::fs::metadata(&t).unwrap().permissions().mode() & 0o777, 0o750);
        std::fs::remove_dir_all(&d).ok();
    }

    #[derive(Default)]
    struct Mem {
        files: Rc<RefCell<HashMap<PathBuf, Vec<u8>>>>,
        modes: RefCell<HashMap<PathBuf, u32>>,
        overwrite_rename: bool,
        fail_tmp_plain_rename: bool,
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
        fn create(&self, p: &Path) -> Result<Box<dyn Write>, String> {
            self.files.borrow_mut().insert(p.to_path_buf(), Vec::new());
            Ok(Box::new(MemFile(self.files.clone(), p.to_path_buf())))
        }
        fn rename(&self, from: &Path, to: &Path, overwrite: bool) -> Result<(), String> {
            let mut f = self.files.borrow_mut();
            if f.contains_key(to) && !(overwrite && self.overwrite_rename) {
                return Err("exists".into());
            }
            if !overwrite && self.fail_tmp_plain_rename && from.to_string_lossy().ends_with(PART) {
                return Err("denied".into());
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
        fn mode(&self, p: &Path) -> Option<u32> {
            if self.files.borrow().contains_key(p) {
                Some(*self.modes.borrow().get(p).unwrap_or(&0o644))
            } else {
                None
            }
        }
        fn set_mode(&self, p: &Path, m: u32) {
            self.modes.borrow_mut().insert(p.to_path_buf(), m);
        }
    }

    fn mem_with(target: &str, content: &str, overwrite_rename: bool) -> Mem {
        let m = Mem { overwrite_rename, ..Default::default() };
        m.files.borrow_mut().insert(PathBuf::from(target), content.as_bytes().to_vec());
        m
    }

    #[test]
    fn remote_write_uses_overwrite_rename_when_available() {
        let m = mem_with("/r/report.txt", "old", true);
        write_remote(&m, Path::new("/r/report.txt"), &mut &b"new"[..]).unwrap();
        let f = m.files.borrow();
        assert_eq!(f[Path::new("/r/report.txt")], b"new");
        assert_eq!(f.len(), 1);
    }

    #[test]
    fn remote_write_falls_back_to_move_aside_and_cleans_up() {
        let m = mem_with("/r/report.txt", "old", false);
        write_remote(&m, Path::new("/r/report.txt"), &mut &b"new"[..]).unwrap();
        let f = m.files.borrow();
        assert_eq!(f[Path::new("/r/report.txt")], b"new");
        assert_eq!(f.len(), 1);
    }

    #[test]
    fn remote_fallback_restores_original_when_final_rename_fails() {
        let mut m = mem_with("/r/report.txt", "old", false);
        m.fail_tmp_plain_rename = true;
        let err = write_remote(&m, Path::new("/r/report.txt"), &mut &b"new"[..]);
        assert!(err.is_err());
        let f = m.files.borrow();
        assert_eq!(f[Path::new("/r/report.txt")], b"old");
        assert_eq!(f.len(), 1);
    }

    #[test]
    fn remote_interrupted_write_keeps_original_and_removes_temp() {
        let m = mem_with("/r/report.txt", "old", true);
        assert!(write_remote(&m, Path::new("/r/report.txt"), &mut Half(2)).is_err());
        let f = m.files.borrow();
        assert_eq!(f[Path::new("/r/report.txt")], b"old");
        assert_eq!(f.len(), 1);
    }

    #[test]
    fn remote_new_file_and_mode_preserved() {
        let m = mem_with("/r/run.sh", "old", true);
        m.modes.borrow_mut().insert(PathBuf::from("/r/run.sh"), 0o755);
        write_remote(&m, Path::new("/r/run.sh"), &mut &b"new"[..]).unwrap();
        assert_eq!(m.mode(Path::new("/r/run.sh")), Some(0o755));
        write_remote(&m, Path::new("/r/fresh.txt"), &mut &b"x"[..]).unwrap();
        assert_eq!(m.files.borrow()[Path::new("/r/fresh.txt")], b"x");
    }
}
