mod sys;

use crate::fsops::{self, ItemReport, Meta, Progress, RemoveReport, Status, Tree, Target, ERR_CANCELLED, ERR_NOT_FOUND};
use std::sync::atomic::{AtomicBool, Ordering};
pub use sys::TrashErr;

pub const ERR_UNAVAILABLE: &str = "TRASH_UNAVAILABLE";

pub fn trash_all(dir: &str, items: &[Target], cancel: &AtomicBool, progress: &dyn Fn(&Progress)) -> Result<RemoveReport, String> {
    trash_with(&fsops::LocalFs, dir, items, cancel, progress, &sys::trash)
}

pub fn trash_with(
    t: &dyn Tree,
    dir: &str,
    items: &[Target],
    cancel: &AtomicBool,
    progress: &dyn Fn(&Progress),
    backend: &dyn Fn(&str) -> Result<(), TrashErr>,
) -> Result<RemoveReport, String> {
    fsops::check_targets(true, dir, items)?;
    let total = items.len() as u64;
    let mut report = RemoveReport { items: Vec::new(), removed: 0, unknown: false, cancelled: false };
    for (i, it) in items.iter().enumerate() {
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
        if report.cancelled || cancel.load(Ordering::SeqCst) {
            report.cancelled = true;
            r.status = Status::Cancelled;
            r.code = Some(ERR_CANCELLED.into());
            report.items.push(r);
            continue;
        }
        let meta: Result<Meta, fsops::Fail> = t.lstat(&path);
        match meta {
            Err(fsops::Fail::Missing(m)) => {
                r.status = Status::Missing;
                r.code = Some(ERR_NOT_FOUND.into());
                r.message = Some(m);
            }
            Err(f) => {
                r.status = Status::Failed;
                r.code = Some("FAILED".into());
                r.message = Some(f.msg().to_string());
                r.left.push(path.clone());
            }
            Ok(m) if !fsops::expected_ok(&it.ftype, m.node) => {
                r.status = Status::Changed;
                r.code = Some("CHANGED".into());
            }
            Ok(_) => match backend(&path) {
                Ok(()) => {
                    r.status = Status::Removed;
                    r.removed = 1;
                    report.removed += 1;
                }
                Err(TrashErr::Unavailable(m)) => {
                    r.status = Status::Unavailable;
                    r.code = Some(ERR_UNAVAILABLE.into());
                    r.message = Some(m);
                    r.left.push(path.clone());
                }
                Err(TrashErr::Failed(m)) => {
                    r.status = Status::Failed;
                    r.code = Some("FAILED".into());
                    r.message = Some(m);
                    r.left.push(path.clone());
                }
            },
        }
        progress(&Progress { done: i as u64 + 1, total, name: it.name.clone() });
        report.items.push(r);
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::path::{Path, PathBuf};

    fn tgt(name: &str, ftype: &str) -> Target {
        Target { name: name.into(), ftype: ftype.into() }
    }

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("nimbus-trash-{}-{}", name, std::process::id()));
        std::fs::remove_dir_all(&d).ok();
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn s(p: &Path) -> String {
        p.to_string_lossy().into_owned()
    }

    fn no_progress(_: &Progress) {}

    #[test]
    fn reports_each_object_and_continues_after_unavailable_and_failed() {
        let d = tmp("report");
        std::fs::write(d.join("a"), b"1").unwrap();
        std::fs::write(d.join("b"), b"1").unwrap();
        std::fs::write(d.join("c"), b"1").unwrap();
        std::fs::create_dir(d.join("dir")).unwrap();
        let seen = RefCell::new(Vec::new());
        let backend = |p: &str| {
            seen.borrow_mut().push(p.to_string());
            if p.ends_with("b") {
                Err(TrashErr::Unavailable("no trash here".into()))
            } else if p.ends_with("c") {
                Err(TrashErr::Failed("denied".into()))
            } else {
                Ok(())
            }
        };
        let items = [tgt("a", "file"), tgt("b", "file"), tgt("c", "nondir"), tgt("dir", "dir"), tgt("gone", "file")];
        let r = trash_with(&fsops::LocalFs, &s(&d), &items, &AtomicBool::new(false), &no_progress, &backend).unwrap();
        let st: Vec<Status> = r.items.iter().map(|i| i.status).collect();
        assert_eq!(st, vec![Status::Removed, Status::Unavailable, Status::Failed, Status::Removed, Status::Missing]);
        assert_eq!(r.items[1].code.as_deref(), Some(ERR_UNAVAILABLE));
        assert_eq!(r.items[1].message.as_deref(), Some("no trash here"));
        assert_eq!(r.items[1].left.len(), 1);
        assert_eq!(r.removed, 2);
        assert_eq!(seen.borrow().len(), 4);
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn changed_type_is_not_sent_to_the_backend_and_paths_are_checked_first() {
        let d = tmp("changed");
        std::fs::create_dir(d.join("x")).unwrap();
        let backend = |_: &str| -> Result<(), TrashErr> { panic!("must not be called") };
        let r = trash_with(&fsops::LocalFs, &s(&d), &[tgt("x", "file")], &AtomicBool::new(false), &no_progress, &backend).unwrap();
        assert_eq!(r.items[0].status, Status::Changed);
        for bad in [tgt("..", "dir"), tgt("a/b", "file"), tgt("", "file"), tgt("x", "weird")] {
            let e = trash_with(&fsops::LocalFs, &s(&d), &[bad], &AtomicBool::new(false), &no_progress, &backend).unwrap_err();
            assert!(e.starts_with(fsops::ERR_PATH), "{e}");
        }
        let e = trash_with(&fsops::LocalFs, "relative/dir", &[tgt("x", "dir")], &AtomicBool::new(false), &no_progress, &backend).unwrap_err();
        assert!(e.starts_with(fsops::ERR_PATH));
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn cancel_between_objects_marks_the_rest() {
        let d = tmp("cancel");
        for n in ["a", "b", "c"] {
            std::fs::write(d.join(n), b"1").unwrap();
        }
        let flag = AtomicBool::new(false);
        let backend = |_: &str| {
            flag.store(true, Ordering::SeqCst);
            Ok(())
        };
        let items = [tgt("a", "file"), tgt("b", "file"), tgt("c", "file")];
        let r = trash_with(&fsops::LocalFs, &s(&d), &items, &flag, &no_progress, &backend).unwrap();
        assert!(r.cancelled);
        let st: Vec<Status> = r.items.iter().map(|i| i.status).collect();
        assert_eq!(st, vec![Status::Removed, Status::Cancelled, Status::Cancelled]);
        std::fs::remove_dir_all(&d).ok();
    }

    #[cfg(target_os = "linux")]
    fn trash_base() -> PathBuf {
        std::env::var("XDG_DATA_HOME").ok().filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| {
            PathBuf::from(std::env::var("HOME").unwrap()).join(".local/share")
        })
    }

    #[cfg(target_os = "linux")]
    fn forget_trashed(name: &str) {
        let base = trash_base();
        let files = base.join("Trash/files");
        let info = base.join("Trash/info");
        for e in std::fs::read_dir(&files).into_iter().flatten().flatten() {
            let n = e.file_name().to_string_lossy().into_owned();
            if n == name || n.starts_with(&format!("{name}.")) {
                let p = e.path();
                if std::fs::symlink_metadata(&p).map(|m| m.is_dir()).unwrap_or(false) {
                    std::fs::remove_dir_all(&p).ok();
                } else {
                    std::fs::remove_file(&p).ok();
                }
                std::fs::remove_file(info.join(format!("{n}.trashinfo"))).ok();
            }
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_trash_takes_file_folder_and_link_but_never_the_link_target() {
        let home = PathBuf::from(std::env::var("HOME").unwrap());
        let d = home.join(format!("nimbus-trash-it-{}", std::process::id()));
        let u = format!("nimbus-trash-it-{}", std::process::id());
        let (f, fo, l) = (format!("{u}-file.txt"), format!("{u}-folder"), format!("{u}-link.txt"));
        std::fs::remove_dir_all(&d).ok();
        std::fs::create_dir_all(d.join(format!("{fo}/inner"))).unwrap();
        std::fs::write(d.join(format!("{fo}/inner/f.txt")), b"in").unwrap();
        std::fs::write(d.join(&f), b"data").unwrap();
        std::fs::write(d.join("target.txt"), b"keep").unwrap();
        std::os::unix::fs::symlink(d.join("target.txt"), d.join(&l)).unwrap();
        let items = [tgt(&f, "file"), tgt(&fo, "dir"), tgt(&l, "link")];
        let r = trash_all(&s(&d), &items, &AtomicBool::new(false), &no_progress).unwrap();
        let unavailable = r.items.iter().any(|i| i.status == Status::Unavailable);
        let result = std::panic::catch_unwind(|| {
            if unavailable {
                eprintln!("SKIP: gio trash unavailable: {:?}", r.items.iter().map(|i| i.message.clone()).collect::<Vec<_>>());
                return;
            }
            for i in &r.items {
                assert_eq!(i.status, Status::Removed, "{i:?}");
            }
            assert!(!d.join(&f).exists());
            assert!(!d.join(&fo).exists());
            assert!(std::fs::symlink_metadata(d.join(&l)).is_err());
            assert_eq!(std::fs::read(d.join("target.txt")).unwrap(), b"keep");
            assert!(std::fs::symlink_metadata(trash_base().join("Trash/files").join(&l)).unwrap().file_type().is_symlink());
        });
        std::fs::remove_dir_all(&d).ok();
        for n in [&f, &fo, &l] {
            forget_trashed(n);
        }
        if let Err(e) = result {
            std::panic::resume_unwind(e);
        }
    }
}
