#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Disposition {
    Trashed,
    Permanent,
    Unknown,
}

#[derive(Debug, PartialEq, Eq)]
pub enum TrashErr {
    Unavailable(String),
    Failed(String),
}

#[cfg(any(windows, test))]
pub fn drive_root(p: &str) -> Option<String> {
    let b = p.as_bytes();
    if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/') {
        Some(format!("{}:\\", (b[0] as char).to_ascii_uppercase()))
    } else {
        None
    }
}

#[cfg(any(windows, test))]
pub fn shell_path(p: &str) -> Option<Vec<u16>> {
    if p.contains('\0') {
        return None;
    }
    let mut w: Vec<u16> = p.replace('/', "\\").encode_utf16().collect();
    if w.len() >= 260 {
        return None;
    }
    w.extend([0, 0]);
    Some(w)
}

#[cfg(target_os = "linux")]
pub fn trash(p: &str, _hwnd: isize) -> Result<Disposition, TrashErr> {
    use gio::prelude::*;
    match gio::File::for_path(p).trash(gio::Cancellable::NONE) {
        Ok(()) => Ok(Disposition::Trashed),
        Err(e) if e.matches(gio::IOErrorEnum::NotSupported) => Err(TrashErr::Unavailable(e.message().to_string())),
        Err(e) => Err(TrashErr::Failed(e.message().to_string())),
    }
}

#[cfg(target_os = "macos")]
pub fn trash(p: &str, _hwnd: isize) -> Result<Disposition, TrashErr> {
    use objc2_foundation::{NSFileManager, NSString, NSURL};
    let is_dir = std::fs::symlink_metadata(p).map(|m| m.file_type().is_dir()).unwrap_or(false);
    objc2::rc::autoreleasepool(|_| {
        let url = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(p), is_dir);
        let fm = NSFileManager::defaultManager();
        match fm.trashItemAtURL_resultingItemURL_error(&url, None) {
            Ok(()) => Ok(Disposition::Trashed),
            Err(e) if e.code() == 3328 && e.domain().to_string() == "NSCocoaErrorDomain" => {
                Err(TrashErr::Unavailable(e.localizedDescription().to_string()))
            }
            Err(e) => Err(TrashErr::Failed(e.localizedDescription().to_string())),
        }
    })
}

#[cfg(windows)]
fn bin_count(root: &[u16]) -> Option<i64> {
    use windows_sys::Win32::UI::Shell::{SHQueryRecycleBinW, SHQUERYRBINFO};
    let mut info: SHQUERYRBINFO = unsafe { std::mem::zeroed() };
    info.cbSize = std::mem::size_of::<SHQUERYRBINFO>() as u32;
    if unsafe { SHQueryRecycleBinW(root.as_ptr(), &mut info) } >= 0 {
        Some(info.i64NumItems)
    } else {
        None
    }
}

#[cfg(windows)]
struct Com(bool);

#[cfg(windows)]
impl Drop for Com {
    fn drop(&mut self) {
        if self.0 {
            unsafe { windows_sys::Win32::System::Com::CoUninitialize() };
        }
    }
}

#[cfg(windows)]
pub fn trash(p: &str, hwnd: isize) -> Result<Disposition, TrashErr> {
    use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
    use windows_sys::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
    use windows_sys::Win32::UI::Shell::{
        SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT, FOF_WANTNUKEWARNING, FO_DELETE, SHFILEOPSTRUCTW,
    };
    const DRIVE_FIXED: u32 = 3;
    let Some(root) = drive_root(p) else {
        return Err(TrashErr::Unavailable("корзина доступна только для файлов на локальном диске".into()));
    };
    let root_w: Vec<u16> = root.encode_utf16().chain(std::iter::once(0)).collect();
    if unsafe { GetDriveTypeW(root_w.as_ptr()) } != DRIVE_FIXED {
        return Err(TrashErr::Unavailable("корзина доступна только на несъёмных локальных дисках".into()));
    }
    let Some(from) = shell_path(p) else {
        return Err(TrashErr::Unavailable("путь слишком длинный для корзины".into()));
    };
    let _com = Com(unsafe { CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32) } >= 0);
    let before = bin_count(&root_w);
    let mut op: SHFILEOPSTRUCTW = unsafe { std::mem::zeroed() };
    op.hwnd = hwnd as *mut std::ffi::c_void;
    op.wFunc = FO_DELETE;
    op.pFrom = from.as_ptr();
    op.fFlags = (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT | FOF_WANTNUKEWARNING) as u16;
    let rc = unsafe { SHFileOperationW(&mut op) };
    if rc != 0 {
        return Err(TrashErr::Failed(format!("SHFileOperation: код {rc:#x}")));
    }
    if op.fAnyOperationsAborted != 0 || std::fs::symlink_metadata(p).is_ok() {
        return Err(TrashErr::Failed("объект не перемещён в корзину".into()));
    }
    Ok(match (before, bin_count(&root_w)) {
        (Some(b), Some(a)) if a > b => Disposition::Trashed,
        (Some(_), Some(_)) => Disposition::Permanent,
        _ => Disposition::Unknown,
    })
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
pub fn trash(_: &str, _: isize) -> Result<Disposition, TrashErr> {
    Err(TrashErr::Unavailable("корзина не поддерживается на этой системе".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drive_root_takes_only_local_drive_letters() {
        assert_eq!(drive_root("c:\\Users\\a").as_deref(), Some("C:\\"));
        assert_eq!(drive_root("D:/data/x").as_deref(), Some("D:\\"));
        assert_eq!(drive_root("\\\\server\\share\\a"), None);
        assert_eq!(drive_root("\\\\?\\C:\\a"), None);
        assert_eq!(drive_root("C:a"), None);
        assert_eq!(drive_root("/home/a"), None);
    }

    #[test]
    fn shell_path_is_double_nul_terminated_with_backslashes_and_bounded() {
        let w = shell_path("C:/Users/я/a b.txt").unwrap();
        assert_eq!(&w[w.len() - 2..], &[0, 0]);
        assert_eq!(String::from_utf16(&w[..w.len() - 2]).unwrap(), "C:\\Users\\я\\a b.txt");
        assert!(shell_path("C:\\a\0b").is_none());
        let long = format!("C:\\{}", "a".repeat(260));
        assert!(shell_path(&long).is_none());
        assert!(shell_path(&format!("C:\\{}", "a".repeat(250))).is_some());
    }
}
