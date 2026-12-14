#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod atomic;
mod conn_log;
mod exec_core;
#[cfg(test)]
mod it_sftp;
mod ssh;
mod term;
mod vault;

use base64::Engine;
use serde::Serialize;
use ssh::{ControlMap, ExecOut, OwnersMap, Retry, ServerCfg};
use ssh2::FileStat;
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};
use term::{TermMap, TermMsg};

struct AppState {
    controls: ControlMap,
    owners: OwnersMap,
    terms: TermMap,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FileEntry {
    name: String,
    ftype: String,
    size: u64,
    perms: String,
    owner: String,
    mtime: u64,
    hidden: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PreviewOut {
    text: Option<String>,
    size: u64,
}

fn stat_entry(name: String, st: &FileStat, owners: &HashMap<u32, String>) -> FileEntry {
    let perm = st.perm.unwrap_or(0);
    let is_link = perm & 0o170000 == 0o120000;
    let is_dir = st.is_dir();
    let hidden = name.starts_with('.');
    FileEntry {
        ftype: if is_dir {
            "dir".into()
        } else if is_link {
            "link".into()
        } else {
            "file".into()
        },
        size: st.size.unwrap_or(0),
        perms: ssh::perms_string(perm & 0o777, is_dir, is_link),
        owner: st
            .uid
            .map(|u| owners.get(&u).cloned().unwrap_or_else(|| u.to_string()))
            .unwrap_or_default(),
        mtime: st.mtime.unwrap_or(0),
        hidden,
        name,
    }
}

fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> impl std::future::Future<Output = Result<T, String>> {
    async move {
        tauri::async_runtime::spawn_blocking(f)
            .await
            .map_err(|e| e.to_string())?
    }
}

#[tauri::command]
async fn ssh_poll(
    state: State<'_, AppState>,
    cfg: ServerCfg,
    cmd: String,
) -> Result<ExecOut, String> {
    let controls = state.controls.clone();
    blocking(move || ssh::with_session(&controls, &cfg, Retry::Safe, |s| ssh::exec_checked(s, &cmd, ssh::WAIT_SHORT))).await
}

#[tauri::command]
async fn ssh_exec(
    state: State<'_, AppState>,
    cfg: ServerCfg,
    cmd: String,
) -> Result<ExecOut, String> {
    let controls = state.controls.clone();
    blocking(move || ssh::with_session(&controls, &cfg, Retry::Never, |s| ssh::exec(s, &ssh::pool_key(&cfg), &cmd, ssh::WAIT_LONG))).await
}

#[tauri::command]
async fn ssh_exec_pty(
    state: State<'_, AppState>,
    cfg: ServerCfg,
    cmd: String,
) -> Result<ExecOut, String> {
    let controls = state.controls.clone();
    let id = cfg.id.clone();
    blocking(move || ssh::with_session(&controls, &cfg, Retry::Never, |s| ssh::exec_pty(s, &ssh::pool_key(&cfg), &id, &cmd, ssh::WAIT_LONG))).await
}

#[tauri::command]
fn provide_secret(key: String, value: String) {
    ssh::set_secret(key, value);
}

#[tauri::command]
fn clear_secret(key: String) {
    ssh::clear_secret(&key);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VaultStatus {
    exists: bool,
    unlocked: bool,
}

#[tauri::command]
fn vault_status() -> VaultStatus {
    VaultStatus {
        exists: vault::exists(),
        unlocked: vault::is_unlocked(),
    }
}

#[tauri::command]
fn vault_create(password: String) -> Result<(), String> {
    vault::create(&password)
}

#[tauri::command]
fn vault_unlock(password: String) -> Result<(), String> {
    let secrets = vault::unlock(&password)?;
    for (k, v) in secrets {
        ssh::set_secret(k, v);
    }
    Ok(())
}

#[tauri::command]
fn vault_store(id: String, value: String) -> Result<(), String> {
    ssh::set_secret(id.clone(), value.clone());
    vault::store(&id, &value)
}

#[tauri::command]
fn vault_forget(id: String) -> Result<(), String> {
    vault::forget(&id)
}

#[tauri::command]
fn vault_lock() {
    vault::lock();
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ServiceUnit {
    name: String,
    load: String,
    active: String,
    sub: String,
    desc: String,
}

#[tauri::command]
async fn list_services(
    state: State<'_, AppState>,
    cfg: ServerCfg,
) -> Result<Vec<ServiceUnit>, String> {
    let controls = state.controls.clone();
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Safe, |s| {
            let res = ssh::exec_checked(
                s,
                "systemctl list-units --type=service --all --no-legend --no-pager --plain 2>/dev/null",
                ssh::WAIT_SHORT,
            )?;
            Ok(res
                .out
                .lines()
                .filter_map(|l| {
                    let p: Vec<&str> = l.split_whitespace().collect();
                    if p.len() < 4 || !p[0].ends_with(".service") {
                        return None;
                    }
                    Some(ServiceUnit {
                        name: p[0].trim_end_matches(".service").to_string(),
                        load: p[1].to_string(),
                        active: p[2].to_string(),
                        sub: p[3].to_string(),
                        desc: p[4..].join(" "),
                    })
                })
                .collect())
        })
    })
    .await
}

#[tauri::command]
async fn systemd_action(
    state: State<'_, AppState>,
    cfg: ServerCfg,
    action: String,
    unit: String,
) -> Result<ExecOut, String> {
    let allowed = ["start", "stop", "restart", "reload", "status", "enable", "disable"];
    if !allowed.contains(&action.as_str()) {
        return Err(format!("недопустимое действие: {action}"));
    }
    let quoted = format!("'{}'", unit.replace('\'', r"'\''"));
    let flags = if action == "status" { " --no-pager -l" } else { "" };
    let cmd = format!("systemctl {action} {quoted}{flags} 2>&1");
    let controls = state.controls.clone();
    blocking(move || ssh::with_session(&controls, &cfg, Retry::Never, |s| ssh::exec(s, &ssh::pool_key(&cfg), &cmd, ssh::WAIT_LONG))).await
}

#[tauri::command]
async fn docker_action(
    state: State<'_, AppState>,
    cfg: ServerCfg,
    action: String,
    name: String,
) -> Result<ExecOut, String> {
    let allowed = ["start", "stop", "restart", "pause", "unpause", "kill", "rm"];
    if !allowed.contains(&action.as_str()) {
        return Err(format!("недопустимое действие: {action}"));
    }
    let quoted = format!("'{}'", name.replace('\'', r"'\''"));
    let cmd = if action == "rm" {
        format!("docker rm -f {quoted} 2>&1")
    } else {
        format!("docker {action} {quoted} 2>&1")
    };
    let controls = state.controls.clone();
    blocking(move || ssh::with_session(&controls, &cfg, Retry::Never, |s| ssh::exec(s, &ssh::pool_key(&cfg), &cmd, ssh::WAIT_LONG))).await
}

#[tauri::command]
fn trust_host_key(label: String, fingerprint: String) -> Result<(), String> {
    ssh::trust_host(&label, &fingerprint)
}

#[tauri::command]
async fn import_ssh_config() -> Result<Vec<ssh::ParsedHost>, String> {
    blocking(|| Ok(ssh::parse_ssh_config())).await
}

#[tauri::command]
fn conn_log_set_enabled(on: bool) {
    conn_log::set_enabled(on);
}

#[tauri::command]
fn conn_log_info() -> conn_log::Info {
    match conn_log::PATH.get() {
        Some(p) => conn_log::info(p),
        None => conn_log::Info { bytes: 0, files: 0 },
    }
}

#[tauri::command]
fn conn_log_clear() -> Result<(), String> {
    match conn_log::PATH.get() {
        Some(p) => conn_log::clear(p),
        None => Ok(()),
    }
}

#[tauri::command]
fn conn_log_export() -> conn_log::ExportData {
    match conn_log::PATH.get() {
        Some(p) => conn_log::export(p),
        None => conn_log::export(std::path::Path::new("")),
    }
}

#[tauri::command]
async fn test_connection(cfg: ServerCfg) -> Result<u64, String> {
    blocking(move || {
        let start = std::time::Instant::now();
        let sess = ssh::connect(&cfg)?;
        ssh::exec_checked(&sess, "true", ssh::WAIT_SHORT)?;
        conn_log::event(conn_log::Stage::Test, conn_log::Class::Ok, &cfg.id);
        Ok(start.elapsed().as_millis() as u64)
    })
    .await
}

#[tauri::command]
async fn sftp_list(
    state: State<'_, AppState>,
    cfg: ServerCfg,
    path: String,
) -> Result<Vec<FileEntry>, String> {
    let controls = state.controls.clone();
    let owners = state.owners.clone();
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Safe, |sess| {
            let names = ssh::owners_for(&owners, sess, &ssh::pool_key(&cfg));
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            let list = sftp.readdir(Path::new(&path)).map_err(|e| e.to_string())?;
            Ok(list
                .into_iter()
                .map(|(p, st)| {
                    stat_entry(
                        p.file_name()
                            .map(|n| n.to_string_lossy().into_owned())
                            .unwrap_or_default(),
                        &st,
                        &names,
                    )
                })
                .collect())
        })
    })
    .await
}

#[tauri::command]
async fn sftp_preview(
    state: State<'_, AppState>,
    cfg: ServerCfg,
    path: String,
) -> Result<PreviewOut, String> {
    let controls = state.controls.clone();
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Safe, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            let mut f = sftp.open(Path::new(&path)).map_err(|e| e.to_string())?;
            let size = f.stat().map(|s| s.size.unwrap_or(0)).unwrap_or(0);
            let mut buf = vec![0u8; 16384];
            let mut read = 0;
            while read < buf.len() {
                match f.read(&mut buf[read..]) {
                    Ok(0) => break,
                    Ok(n) => read += n,
                    Err(e) => return Err(e.to_string()),
                }
            }
            buf.truncate(read);
            let text = if buf.contains(&0) {
                None
            } else {
                Some(String::from_utf8_lossy(&buf).into_owned())
            };
            Ok(PreviewOut { text, size })
        })
    })
    .await
}

#[tauri::command]
async fn sftp_read_text(
    state: State<'_, AppState>,
    cfg: ServerCfg,
    path: String,
) -> Result<String, String> {
    let controls = state.controls.clone();
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Safe, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            let mut f = sftp.open(Path::new(&path)).map_err(|e| e.to_string())?;
            let size = f.stat().map(|s| s.size.unwrap_or(0)).unwrap_or(0);
            if size > 4 * 1024 * 1024 {
                return Err("Файл слишком большой для редактора (> 4 МБ)".into());
            }
            let mut buf = Vec::new();
            f.read_to_end(&mut buf).map_err(|e| e.to_string())?;
            if buf.contains(&0) {
                return Err("Бинарный файл — редактирование недоступно".into());
            }
            Ok(String::from_utf8_lossy(&buf).into_owned())
        })
    })
    .await
}

#[tauri::command]
async fn sftp_write_text(
    state: State<'_, AppState>,
    cfg: ServerCfg,
    path: String,
    content: String,
    allow_direct: bool,
) -> Result<atomic::Written, String> {
    let controls = state.controls.clone();
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Never, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            let fs = ssh::SftpFs(&sftp);
            let o = atomic::Opts { mode: atomic::WriteMode::Replace, allow_direct };
            atomic::write_remote(&fs, Path::new(&path), &mut std::io::Cursor::new(content.as_bytes()), o)
        })
    })
    .await
}

#[tauri::command]
async fn sftp_download(
    state: State<'_, AppState>,
    cfg: ServerCfg,
    remote: String,
    local: String,
    mode: atomic::WriteMode,
    allow_direct: bool,
) -> Result<atomic::Written, String> {
    let controls = state.controls.clone();
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Safe, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            let mut src = sftp.open(Path::new(&remote)).map_err(|e| e.to_string())?;
            atomic::write_local(Path::new(&local), &mut src, atomic::Opts { mode, allow_direct })
        })
    })
    .await
}

#[tauri::command]
async fn sftp_upload(
    state: State<'_, AppState>,
    cfg: ServerCfg,
    local: String,
    remote: String,
    mode: atomic::WriteMode,
    allow_direct: bool,
) -> Result<atomic::Written, String> {
    let controls = state.controls.clone();
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Never, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            let mut src = std::fs::File::open(&local).map_err(|e| e.to_string())?;
            let fs = ssh::SftpFs(&sftp);
            atomic::write_remote(&fs, Path::new(&remote), &mut src, atomic::Opts { mode, allow_direct })
        })
    })
    .await
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct DirResult {
    count: usize,
    direct: usize,
    warnings: Vec<String>,
}

impl DirResult {
    fn ctx(&self, e: String) -> String {
        if self.count == 0 {
            return e;
        }
        format!("{e}\t(уже записано файлов: {}, из них без временного файла: {})", self.count, self.direct)
    }

    fn add(&mut self, w: &atomic::Written) {
        self.count += 1;
        if w.direct {
            self.direct += 1;
        }
        if let Some(x) = &w.warning {
            self.warnings.push(x.clone());
        }
    }
}

fn count_local_files(dir: &Path) -> usize {
    let mut n = 0;
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                n += count_local_files(&p);
            } else {
                n += 1;
            }
        }
    }
    n
}

fn ensure_remote_dir(fs: &ssh::SftpFs, remote: &str, o: atomic::Opts) -> Result<(), String> {
    let p = Path::new(remote);
    if o.mode == atomic::WriteMode::Replace {
        fs.0.mkdir(p, 0o755).ok();
        return Ok(());
    }
    if atomic::RemoteFs::kind(fs, p) != atomic::Kind::Missing {
        return Err(atomic::ERR_CONFLICT.into());
    }
    fs.0.mkdir(p, 0o755).map_err(|e| {
        if atomic::RemoteFs::kind(fs, p) != atomic::Kind::Missing {
            atomic::ERR_CONFLICT.to_string()
        } else {
            e.to_string()
        }
    })
}

fn ensure_local_dir(p: &Path, o: atomic::Opts) -> Result<(), String> {
    if o.mode == atomic::WriteMode::Replace {
        return std::fs::create_dir_all(p).map_err(|e| e.to_string());
    }
    std::fs::create_dir(p).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            atomic::ERR_CONFLICT.to_string()
        } else {
            e.to_string()
        }
    })
}

fn upload_dir_rec(
    app: &AppHandle,
    fs: &ssh::SftpFs,
    local: &Path,
    remote: &str,
    total: usize,
    agg: &mut DirResult,
    o: atomic::Opts,
) -> Result<(), String> {
    ensure_remote_dir(fs, remote, o)?;
    for entry in std::fs::read_dir(local).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let child_remote = format!("{}/{}", remote.trim_end_matches('/'), name);
        if entry.path().is_dir() {
            upload_dir_rec(app, fs, &entry.path(), &child_remote, total, agg, o)?;
        } else {
            let mut src = std::fs::File::open(entry.path()).map_err(|e| e.to_string())?;
            let w = atomic::write_remote(fs, Path::new(&child_remote), &mut src, o).map_err(|e| agg.ctx(e))?;
            agg.add(&w);
            let _ = app.emit("transfer-progress", (agg.count, total, name));
        }
    }
    Ok(())
}

fn download_dir_rec(
    app: &AppHandle,
    sftp: &ssh2::Sftp,
    remote: &str,
    local: &Path,
    total: usize,
    agg: &mut DirResult,
    o: atomic::Opts,
) -> Result<(), String> {
    ensure_local_dir(local, o)?;
    let list = sftp.readdir(Path::new(remote)).map_err(|e| e.to_string())?;
    for (p, st) in list {
        let name = match p.file_name() {
            Some(n) => n.to_string_lossy().into_owned(),
            None => continue,
        };
        let child_remote = format!("{}/{}", remote.trim_end_matches('/'), name);
        let child_local = local.join(&name);
        if st.is_dir() {
            download_dir_rec(app, sftp, &child_remote, &child_local, total, agg, o)?;
        } else {
            let mut src = sftp.open(Path::new(&child_remote)).map_err(|e| e.to_string())?;
            let w = atomic::write_local(&child_local, &mut src, o).map_err(|e| agg.ctx(e))?;
            agg.add(&w);
            let _ = app.emit("transfer-progress", (agg.count, total, name));
        }
    }
    Ok(())
}

fn count_remote_files(sftp: &ssh2::Sftp, remote: &str) -> usize {
    let mut n = 0;
    if let Ok(list) = sftp.readdir(Path::new(remote)) {
        for (p, st) in list {
            let name = p.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
            if st.is_dir() {
                n += count_remote_files(sftp, &format!("{}/{}", remote.trim_end_matches('/'), name));
            } else {
                n += 1;
            }
        }
    }
    n
}

#[tauri::command]
async fn sftp_upload_dir(
    app: AppHandle,
    state: State<'_, AppState>,
    cfg: ServerCfg,
    local: String,
    remote: String,
    mode: atomic::WriteMode,
    allow_direct: bool,
) -> Result<DirResult, String> {
    let controls = state.controls.clone();
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Never, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            let total = count_local_files(Path::new(&local));
            let mut agg = DirResult::default();
            let fs = ssh::SftpFs(&sftp);
            upload_dir_rec(&app, &fs, Path::new(&local), &remote, total, &mut agg, atomic::Opts { mode, allow_direct })?;
            Ok(agg)
        })
    })
    .await
}

#[tauri::command]
async fn sftp_download_dir(
    app: AppHandle,
    state: State<'_, AppState>,
    cfg: ServerCfg,
    remote: String,
    local: String,
    mode: atomic::WriteMode,
    allow_direct: bool,
) -> Result<DirResult, String> {
    let controls = state.controls.clone();
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Safe, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            let total = count_remote_files(&sftp, &remote);
            let mut agg = DirResult::default();
            download_dir_rec(&app, &sftp, &remote, Path::new(&local), total, &mut agg, atomic::Opts { mode, allow_direct })?;
            Ok(agg)
        })
    })
    .await
}

#[tauri::command]
async fn sftp_rename(
    state: State<'_, AppState>,
    cfg: ServerCfg,
    from: String,
    to: String,
) -> Result<(), String> {
    let controls = state.controls.clone();
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Never, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            sftp.rename(Path::new(&from), Path::new(&to), None)
                .map_err(|e| e.to_string())
        })
    })
    .await
}

#[tauri::command]
async fn sftp_delete(
    state: State<'_, AppState>,
    cfg: ServerCfg,
    path: String,
    is_dir: bool,
) -> Result<(), String> {
    let controls = state.controls.clone();
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Never, |sess| {
            if is_dir {
                let quoted = format!("'{}'", path.replace('\'', r"'\''"));
                let res = ssh::exec(sess, &ssh::pool_key(&cfg), &format!("rm -rf -- {quoted}"), ssh::WAIT_LONG)?;
                if res.outcome != ssh::Outcome::Exited || res.code != Some(0) {
                    return Err(res.failure_text());
                }
                Ok(())
            } else {
                let sftp = sess.sftp().map_err(|e| e.to_string())?;
                sftp.unlink(Path::new(&path)).map_err(|e| e.to_string())
            }
        })
    })
    .await
}

#[tauri::command]
async fn sftp_chmod(
    state: State<'_, AppState>,
    cfg: ServerCfg,
    path: String,
    mode: u32,
) -> Result<(), String> {
    let controls = state.controls.clone();
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Never, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            sftp.setstat(
                Path::new(&path),
                FileStat {
                    size: None,
                    uid: None,
                    gid: None,
                    perm: Some(mode),
                    atime: None,
                    mtime: None,
                },
            )
            .map_err(|e| e.to_string())
        })
    })
    .await
}

#[tauri::command]
async fn sftp_mkdir(
    state: State<'_, AppState>,
    cfg: ServerCfg,
    path: String,
) -> Result<(), String> {
    let controls = state.controls.clone();
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Never, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            sftp.mkdir(Path::new(&path), 0o755).map_err(|e| e.to_string())
        })
    })
    .await
}

#[tauri::command]
fn local_list(path: String) -> Result<Vec<FileEntry>, String> {
    let mut out = Vec::new();
    for entry in std::fs::read_dir(&path).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let md = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let mtime = md
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        #[cfg(unix)]
        let (perms, owner) = {
            use std::os::unix::fs::MetadataExt;
            use std::os::unix::fs::PermissionsExt;
            (
                ssh::perms_string(md.permissions().mode() & 0o777, md.is_dir(), false),
                md.uid().to_string(),
            )
        };
        #[cfg(not(unix))]
        let (perms, owner) = (String::from("—"), String::new());
        out.push(FileEntry {
            ftype: if md.is_dir() { "dir".into() } else { "file".into() },
            size: md.len(),
            perms,
            owner,
            mtime,
            hidden: name.starts_with('.'),
            name,
        });
    }
    Ok(out)
}

#[tauri::command]
fn home_dir() -> String {
    std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| "/".into())
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("config.json"))
}

#[tauri::command]
fn load_config(app: AppHandle) -> Result<serde_json::Value, String> {
    let path = config_path(&app)?;
    match std::fs::read_to_string(&path) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| e.to_string()),
        Err(_) => Ok(serde_json::json!(null)),
    }
}

#[tauri::command]
fn save_config(app: AppHandle, cfg: serde_json::Value) -> Result<(), String> {
    let path = config_path(&app)?;
    std::fs::write(&path, serde_json::to_string_pretty(&cfg).unwrap())
        .map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).ok();
    }
    Ok(())
}

#[tauri::command]
fn term_open(
    app: AppHandle,
    state: State<'_, AppState>,
    cfg: ServerCfg,
    termId: String,
    cols: u32,
    rows: u32,
) {
    term::open(app, state.terms.clone(), cfg, termId, cols, rows);
}

#[tauri::command]
fn term_write(state: State<'_, AppState>, termId: String, data: String) -> Result<(), String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| e.to_string())?;
    if let Some(tx) = state.terms.lock().unwrap().get(&termId) {
        tx.send(TermMsg::Data(bytes)).ok();
    }
    Ok(())
}

#[tauri::command]
fn term_resize(state: State<'_, AppState>, termId: String, cols: u32, rows: u32) {
    if let Some(tx) = state.terms.lock().unwrap().get(&termId) {
        tx.send(TermMsg::Resize(cols, rows)).ok();
    }
}

#[tauri::command]
fn term_close(state: State<'_, AppState>, termId: String) {
    if let Some(tx) = state.terms.lock().unwrap().remove(&termId) {
        tx.send(TermMsg::Close).ok();
    }
}

#[tauri::command]
fn disconnect_server(state: State<'_, AppState>, serverId: String, cfg: Option<ServerCfg>) {
    ssh::set_current_key(&serverId, cfg.as_ref().map(ssh::conn_key));
    ssh::purge_server(&mut state.controls.lock().unwrap(), &serverId);
    ssh::purge_server(&mut state.owners.lock().unwrap(), &serverId);
    ssh::drop_detached(&serverId);
    ssh::clear_secret(&serverId);
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::TrayIconBuilder;

    let show = MenuItem::with_id(app, "show", "Показать Nimbus", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Выход", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;
    TrayIconBuilder::with_id("main-tray")
        .icon(app.default_window_icon().unwrap().clone())
        .tooltip("Nimbus")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => {
                if let Some(win) = app.get_webview_window("main") {
                    win.show().ok();
                    win.unminimize().ok();
                    win.set_focus().ok();
                }
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .build(app)?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            setup_tray(app)?;
            if let Ok(dir) = app.path().app_config_dir() {
                std::fs::create_dir_all(&dir).ok();
                let _ = ssh::KNOWN_HOSTS.set(dir.join("known_hosts"));
                let _ = conn_log::PATH.set(dir.join("connection.log"));
                let _ = vault::VAULT_PATH.set(dir.join("vault.bin"));
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                window.hide().ok();
                api.prevent_close();
            }
        })
        .manage(AppState {
            controls: Arc::new(Mutex::new(HashMap::new())),
            owners: Arc::new(Mutex::new(HashMap::new())),
            terms: Arc::new(Mutex::new(HashMap::new())),
        })
        .invoke_handler(tauri::generate_handler![
            conn_log_set_enabled,
            conn_log_info,
            conn_log_clear,
            conn_log_export,
            ssh_exec,
            ssh_poll,
            ssh_exec_pty,
            docker_action,
            systemd_action,
            list_services,
            provide_secret,
            clear_secret,
            vault_status,
            vault_create,
            vault_unlock,
            vault_store,
            vault_forget,
            vault_lock,
            trust_host_key,
            import_ssh_config,
            test_connection,
            sftp_list,
            sftp_preview,
            sftp_read_text,
            sftp_write_text,
            sftp_download,
            sftp_upload_dir,
            sftp_download_dir,
            sftp_upload,
            sftp_rename,
            sftp_delete,
            sftp_chmod,
            sftp_mkdir,
            local_list,
            home_dir,
            load_config,
            save_config,
            term_open,
            term_write,
            term_resize,
            term_close,
            disconnect_server
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
