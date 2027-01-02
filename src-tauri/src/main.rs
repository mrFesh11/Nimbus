#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod atomic;
mod close_flow;
mod conn_log;
mod exec_core;
mod fsops;
mod hashing;
#[cfg(test)]
mod it_sftp;
#[cfg(test)]
mod it_term;
mod panels;
mod ssh;
mod trash;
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
    let special = matches!(perm & 0o170000, 0o140000 | 0o060000 | 0o020000 | 0o010000);
    FileEntry {
        ftype: if is_dir {
            "dir".into()
        } else if is_link {
            "link".into()
        } else if special {
            "other".into()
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
    blocking(move || ssh::with_session(&controls, &cfg, Retry::Safe, |sess| list_remote(&owners, sess, &ssh::pool_key(&cfg), &path))).await
}

fn p_name(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

fn list_remote(owners: &OwnersMap, sess: &ssh2::Session, key: &str, path: &str) -> Result<Vec<FileEntry>, String> {
    let names = ssh::owners_for(owners, sess, key);
    let sftp = sess.sftp().map_err(|e| e.to_string())?;
    let list = sftp.readdir(Path::new(path)).map_err(|e| e.to_string())?;
    Ok(list.into_iter().map(|(p, st)| stat_entry(p_name(&p), &st, &names)).collect())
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
            let pre = sftp.stat(Path::new(&path)).map_err(|e| e.to_string())?;
            let Some(perm) = pre.perm else {
                return Err(fsops::ERR_NO_TYPE.into());
            };
            if perm & 0o170000 != 0o100000 {
                return Ok(PreviewOut { text: None, size: pre.size.unwrap_or(0) });
            }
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
) -> Result<fsops::TextRead, String> {
    let controls = state.controls.clone();
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Safe, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            let pre = sftp.stat(Path::new(&path)).map_err(|e| e.to_string())?;
            fsops::remote_text_gate(pre.perm, pre.size)?;
            let mut f = sftp.open(Path::new(&path)).map_err(|e| e.to_string())?;
            let st = f.stat().ok();
            let mut buf = Vec::new();
            std::io::Read::read_to_end(&mut std::io::Read::take(&mut f, 4 * 1024 * 1024 + 1), &mut buf).map_err(|e| e.to_string())?;
            fsops::decode_stamped(buf, st.as_ref().and_then(|s| s.mtime), 0, st.as_ref().and_then(|s| s.size))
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
            let o = atomic::Opts { mode: atomic::WriteMode::Replace, allow_direct, hash: false };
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
    hash: Option<bool>,
) -> Result<atomic::Written, String> {
    let controls = state.controls.clone();
    let hash = hash.unwrap_or(false);
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Safe, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            let mut src = sftp.open(Path::new(&remote)).map_err(|e| e.to_string())?;
            atomic::write_local(Path::new(&local), &mut src, atomic::Opts { mode, allow_direct, hash })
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
    hash: Option<bool>,
) -> Result<atomic::Written, String> {
    let controls = state.controls.clone();
    let hash = hash.unwrap_or(false);
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Never, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            let mut src = std::fs::File::open(&local).map_err(|e| e.to_string())?;
            let fs = ssh::SftpFs(&sftp);
            atomic::write_remote(&fs, Path::new(&remote), &mut src, atomic::Opts { mode, allow_direct, hash })
        })
    })
    .await
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct DirResult {
    count: usize,
    direct: usize,
    warnings: Vec<String>,
    skipped: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total: Option<usize>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    hashes: Vec<hashing::FileHash>,
}

impl DirResult {
    fn ctx(&self, e: String) -> String {
        if self.count == 0 {
            return e;
        }
        format!("{e}\t(уже записано файлов: {}, из них без временного файла: {})", self.count, self.direct)
    }

    fn add(&mut self, w: &atomic::Written, rel: &str) {
        if let Some(sha256) = &w.sha256 {
            self.hashes.push(hashing::FileHash { path: rel.to_string(), sha256: sha256.clone() });
        }
        self.count += 1;
        if w.direct {
            self.direct += 1;
        }
        if let Some(x) = &w.warning {
            self.warnings.push(x.clone());
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum LocalKind {
    Dir,
    File,
    Link,
}

fn local_kind(p: &Path) -> LocalKind {
    match std::fs::symlink_metadata(p) {
        Ok(m) if m.file_type().is_symlink() => LocalKind::Link,
        Ok(m) if m.is_dir() => LocalKind::Dir,
        _ => LocalKind::File,
    }
}

fn count_local_files(dir: &Path) -> usize {
    let mut n = 0;
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            let p = e.path();
            match local_kind(&p) {
                LocalKind::Dir => n += count_local_files(&p),
                LocalKind::File => n += 1,
                LocalKind::Link => {}
            }
        }
    }
    n
}

fn emit_progress(app: &AppHandle, op: Option<&str>, done: usize, total: usize, name: &str) {
    let _ = app.emit("transfer-progress", (done, total, name));
    if let Some(id) = op {
        let _ = app.emit("fs-progress", serde_json::json!({"opId": id, "op": "transfer", "done": done, "total": total, "name": name}));
    }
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

fn child_rel(rel: &str, name: &str) -> String {
    if rel.is_empty() {
        name.to_string()
    } else {
        format!("{rel}/{name}")
    }
}

fn upload_dir_rec(
    app: &AppHandle,
    op: Option<&str>,
    fs: &ssh::SftpFs,
    local: &Path,
    remote: &str,
    rel: &str,
    total: usize,
    agg: &mut DirResult,
    o: atomic::Opts,
) -> Result<(), String> {
    ensure_remote_dir(fs, remote, o)?;
    for entry in std::fs::read_dir(local).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let child_remote = format!("{}/{}", remote.trim_end_matches('/'), name);
        let path = entry.path();
        let kind = local_kind(&path);
        if kind == LocalKind::Link {
            agg.warnings.push(format!("{}: символическая ссылка пропущена", path.display()));
        } else if kind == LocalKind::Dir {
            upload_dir_rec(app, op, fs, &path, &child_remote, &child_rel(rel, &name), total, agg, o)?;
        } else {
            let mut src = std::fs::File::open(&path).map_err(|e| e.to_string())?;
            let w = atomic::write_remote(fs, Path::new(&child_remote), &mut src, o).map_err(|e| agg.ctx(e))?;
            agg.add(&w, &child_rel(rel, &name));
            emit_progress(app, op, agg.count, total, &name);
        }
    }
    Ok(())
}

fn download_dir_rec(
    app: &AppHandle,
    op: Option<&str>,
    sftp: &ssh2::Sftp,
    remote: &str,
    local: &Path,
    rel: &str,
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
            download_dir_rec(app, op, sftp, &child_remote, &child_local, &child_rel(rel, &name), total, agg, o)?;
        } else {
            let mut src = sftp.open(Path::new(&child_remote)).map_err(|e| e.to_string())?;
            let w = atomic::write_local(&child_local, &mut src, o).map_err(|e| agg.ctx(e))?;
            agg.add(&w, &child_rel(rel, &name));
            emit_progress(app, op, agg.count, total, &name);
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
    op_id: Option<String>,
    hash: Option<bool>,
) -> Result<DirResult, String> {
    let controls = state.controls.clone();
    let hash = hash.unwrap_or(false);
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Never, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            let total = count_local_files(Path::new(&local));
            let mut agg = DirResult { total: Some(total), ..DirResult::default() };
            let fs = ssh::SftpFs(&sftp);
            upload_dir_rec(&app, op_id.as_deref(), &fs, Path::new(&local), &remote, "", total, &mut agg, atomic::Opts { mode, allow_direct, hash })?;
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
    op_id: Option<String>,
    hash: Option<bool>,
) -> Result<DirResult, String> {
    let controls = state.controls.clone();
    let hash = hash.unwrap_or(false);
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Safe, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            let total = count_remote_files(&sftp, &remote);
            let mut agg = DirResult { total: Some(total), ..DirResult::default() };
            download_dir_rec(&app, op_id.as_deref(), &sftp, &remote, Path::new(&local), "", total, &mut agg, atomic::Opts { mode, allow_direct, hash })?;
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

fn progress_to<'a>(app: &'a AppHandle, op_id: &'a str, op: &'static str) -> impl Fn(&fsops::Progress) + 'a {
    move |p| {
        let _ = app.emit(
            "fs-progress",
            serde_json::json!({"opId": op_id, "op": op, "done": p.done, "total": p.total, "name": p.name}),
        );
    }
}

fn owner_lookup(names: &HashMap<u32, String>) -> impl Fn(Option<u32>) -> String + '_ {
    move |u| u.map(|x| names.get(&x).cloned().unwrap_or_else(|| x.to_string())).unwrap_or_default()
}

#[tauri::command]
async fn sftp_remove(
    app: AppHandle,
    state: State<'_, AppState>,
    cfg: ServerCfg,
    dir: String,
    items: Vec<fsops::Target>,
    op_id: String,
) -> Result<fsops::RemoveReport, String> {
    fsops::check_targets(false, &dir, &items)?;
    let (flag, guard) = fsops::begin(&op_id)?;
    let controls = state.controls.clone();
    blocking(move || {
        let _guard = guard;
        ssh::with_session(&controls, &cfg, Retry::Never, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            fsops::remove_all(&fsops::RemoteTree(&sftp), false, &dir, &items, &flag, &progress_to(&app, &op_id, "remove"))
        })
    })
    .await
}

#[tauri::command]
async fn local_remove(
    app: AppHandle,
    dir: String,
    items: Vec<fsops::Target>,
    op_id: String,
) -> Result<fsops::RemoveReport, String> {
    fsops::check_targets(true, &dir, &items)?;
    let (flag, guard) = fsops::begin(&op_id)?;
    blocking(move || {
        let _guard = guard;
        fsops::remove_all(&fsops::LocalFs, true, &dir, &items, &flag, &progress_to(&app, &op_id, "remove"))
    })
    .await
}

#[cfg(windows)]
fn window_handle(w: &tauri::WebviewWindow) -> isize {
    w.hwnd().map(|h| h.0 as isize).unwrap_or(0)
}

#[cfg(not(windows))]
fn window_handle(_: &tauri::WebviewWindow) -> isize {
    0
}

#[tauri::command]
async fn local_trash(
    app: AppHandle,
    window: tauri::WebviewWindow,
    dir: String,
    items: Vec<fsops::Target>,
    op_id: String,
) -> Result<fsops::RemoveReport, String> {
    fsops::check_targets(true, &dir, &items)?;
    let (flag, guard) = fsops::begin(&op_id)?;
    let hwnd = window_handle(&window);
    blocking(move || {
        let _guard = guard;
        trash::trash_all(&dir, &items, hwnd, &flag, &progress_to(&app, &op_id, "trash"))
    })
    .await
}

#[tauri::command]
fn op_cancel(op_id: String) -> bool {
    fsops::cancel(&op_id)
}

#[tauri::command]
async fn sftp_inspect(
    state: State<'_, AppState>,
    cfg: ServerCfg,
    dir: String,
    names: Vec<String>,
) -> Result<Vec<fsops::Info>, String> {
    let controls = state.controls.clone();
    let owners = state.owners.clone();
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Safe, |sess| {
            let map = ssh::owners_for(&owners, sess, &ssh::pool_key(&cfg));
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            let out = fsops::inspect(&fsops::RemoteTree(&sftp), false, &dir, &names, &owner_lookup(&map));
            out
        })
    })
    .await
}

#[tauri::command]
async fn sftp_stat(state: State<'_, AppState>, cfg: ServerCfg, path: String, follow: Option<bool>) -> Result<fsops::Info, String> {
    let controls = state.controls.clone();
    let owners = state.owners.clone();
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Safe, |sess| {
            let map = ssh::owners_for(&owners, sess, &ssh::pool_key(&cfg));
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            let out = fsops::stat_path(&fsops::RemoteTree(&sftp), false, &path, follow.unwrap_or(false), &owner_lookup(&map));
            out
        })
    })
    .await
}

type ManifestOp = Option<(Arc<std::sync::atomic::AtomicBool>, fsops::OpGuard)>;

fn manifest_op(op_id: Option<String>) -> Result<ManifestOp, String> {
    op_id.map(|id| fsops::begin(&id)).transpose()
}

fn stopped(op: &ManifestOp) -> bool {
    op.as_ref().is_some_and(|(f, _)| f.load(std::sync::atomic::Ordering::SeqCst))
}

#[tauri::command]
async fn sftp_tree_manifest(state: State<'_, AppState>, cfg: ServerCfg, dir: String, name: String, op_id: Option<String>) -> Result<Vec<fsops::ManifestEntry>, String> {
    let op = manifest_op(op_id)?;
    let controls = state.controls.clone();
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Safe, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            fsops::tree_manifest_with(&fsops::RemoteTree(&sftp), false, &dir, &name, &|| stopped(&op))
        })
    })
    .await
}

#[tauri::command]
async fn local_tree_manifest(dir: String, name: String, op_id: Option<String>) -> Result<Vec<fsops::ManifestEntry>, String> {
    let op = manifest_op(op_id)?;
    blocking(move || fsops::tree_manifest_with(&fsops::LocalFs, true, &dir, &name, &|| stopped(&op))).await
}

fn hash_progress<'a>(app: &'a AppHandle, op_id: &'a str) -> impl Fn(u64, u64, &str) + 'a {
    let shown = std::cell::Cell::new(0u64);
    move |done, total, name| {
        if done < shown.get() {
            return;
        }
        shown.set(done);
        let _ = app.emit("fs-progress", serde_json::json!({"opId": op_id, "op": "hash", "done": done, "total": total, "name": name}));
    }
}

#[tauri::command]
async fn sftp_hash_files(
    app: AppHandle,
    state: State<'_, AppState>,
    cfg: ServerCfg,
    dir: String,
    name: String,
    paths: Vec<String>,
    op_id: String,
) -> Result<Vec<hashing::HashItem>, String> {
    let (flag, guard) = fsops::begin(&op_id)?;
    let controls = state.controls.clone();
    blocking(move || {
        let _guard = guard;
        let stop = || flag.load(std::sync::atomic::Ordering::SeqCst);
        let emit = hash_progress(&app, &op_id);
        ssh::with_session(&controls, &cfg, Retry::Safe, |sess| hashing::remote_hash(sess, &dir, &name, &paths, true, &stop, &emit).map(|r| r.0))
    })
    .await
}

#[tauri::command]
async fn local_hash_files(app: AppHandle, dir: String, name: String, paths: Vec<String>, op_id: String) -> Result<Vec<hashing::HashItem>, String> {
    let (flag, guard) = fsops::begin(&op_id)?;
    blocking(move || {
        let _guard = guard;
        let stop = || flag.load(std::sync::atomic::Ordering::SeqCst);
        let emit = hash_progress(&app, &op_id);
        hashing::local_hash(&dir, &name, &paths, &stop, &emit)
    })
    .await
}

#[tauri::command]
async fn local_inspect(dir: String, names: Vec<String>) -> Result<Vec<fsops::Info>, String> {
    blocking(move || fsops::inspect(&fsops::LocalFs, true, &dir, &names, &|u| u.map(|x| x.to_string()).unwrap_or_default())).await
}

#[tauri::command]
async fn local_stat(path: String, follow: Option<bool>) -> Result<fsops::Info, String> {
    blocking(move || fsops::stat_path(&fsops::LocalFs, true, &path, follow.unwrap_or(false), &|u| u.map(|x| x.to_string()).unwrap_or_default())).await
}

#[tauri::command]
async fn sftp_make_dir(state: State<'_, AppState>, cfg: ServerCfg, dir: String, name: String) -> Result<(), String> {
    let controls = state.controls.clone();
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Never, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            fsops::make_dir(&fsops::RemoteTree(&sftp), &dir, &name)
        })
    })
    .await
}

#[tauri::command]
async fn sftp_create_file(
    state: State<'_, AppState>,
    cfg: ServerCfg,
    dir: String,
    name: String,
) -> Result<atomic::Written, String> {
    let controls = state.controls.clone();
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Never, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            fsops::create_file(&fsops::RemoteTree(&sftp), &dir, &name)
        })
    })
    .await
}

#[tauri::command]
async fn local_make_dir(dir: String, name: String) -> Result<(), String> {
    blocking(move || fsops::make_dir(&fsops::LocalFs, &dir, &name)).await
}

#[tauri::command]
async fn local_create_file(dir: String, name: String) -> Result<atomic::Written, String> {
    blocking(move || fsops::create_file(&fsops::LocalFs, &dir, &name)).await
}

#[tauri::command]
async fn sftp_move(
    state: State<'_, AppState>,
    cfg: ServerCfg,
    from_dir: String,
    from_name: String,
    to_dir: String,
    to_name: String,
) -> Result<(), String> {
    let controls = state.controls.clone();
    blocking(move || {
        ssh::with_session(&controls, &cfg, Retry::Never, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            fsops::move_item(&fsops::RemoteTree(&sftp), &from_dir, &from_name, &to_dir, &to_name)
        })
    })
    .await
}

#[tauri::command]
async fn local_move(from_dir: String, from_name: String, to_dir: String, to_name: String) -> Result<(), String> {
    blocking(move || fsops::move_item(&fsops::LocalFs, &from_dir, &from_name, &to_dir, &to_name)).await
}

#[tauri::command]
async fn sftp_copy(
    app: AppHandle,
    state: State<'_, AppState>,
    cfg: ServerCfg,
    from_dir: String,
    from_name: String,
    to_dir: String,
    to_name: String,
    mode: atomic::WriteMode,
    allow_direct: bool,
    op_id: String,
) -> Result<DirResult, String> {
    let (flag, guard) = fsops::begin(&op_id)?;
    let controls = state.controls.clone();
    blocking(move || {
        let _guard = guard;
        ssh::with_session(&controls, &cfg, Retry::Never, |sess| {
            let sftp = sess.sftp().map_err(|e| e.to_string())?;
            fsops::copy_item(
                &fsops::RemoteTree(&sftp),
                &from_dir,
                &from_name,
                &to_dir,
                &to_name,
                atomic::Opts { mode, allow_direct, hash: false },
                &flag,
                &progress_to(&app, &op_id, "copy"),
            )
        })
    })
    .await
}

#[tauri::command]
async fn local_copy(
    app: AppHandle,
    from_dir: String,
    from_name: String,
    to_dir: String,
    to_name: String,
    mode: atomic::WriteMode,
    allow_direct: bool,
    op_id: String,
) -> Result<DirResult, String> {
    let (flag, guard) = fsops::begin(&op_id)?;
    blocking(move || {
        let _guard = guard;
        fsops::copy_item(
            &fsops::LocalFs,
            &from_dir,
            &from_name,
            &to_dir,
            &to_name,
            atomic::Opts { mode, allow_direct, hash: false },
            &flag,
            &progress_to(&app, &op_id, "copy"),
        )
    })
    .await
}

#[tauri::command]
async fn local_read_text(path: String) -> Result<fsops::TextRead, String> {
    blocking(move || fsops::read_text_local(&path)).await
}

#[tauri::command]
async fn local_write_text(path: String, content: String, allow_direct: bool) -> Result<atomic::Written, String> {
    blocking(move || fsops::write_text_local(&path, &content, allow_direct)).await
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
        let is_link = md.file_type().is_symlink();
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
                ssh::perms_string(md.permissions().mode() & 0o777, md.is_dir(), is_link),
                md.uid().to_string(),
            )
        };
        #[cfg(not(unix))]
        let (perms, owner) = (String::from("—"), String::new());
        let ftype: String = if is_link {
            "link".into()
        } else if md.is_dir() {
            "dir".into()
        } else if md.is_file() {
            "file".into()
        } else {
            "other".into()
        };
        out.push(FileEntry {
            ftype,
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
    read_config(&config_path(&app)?)
}

fn read_config(path: &Path) -> Result<serde_json::Value, String> {
    match std::fs::read_to_string(path) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(serde_json::json!(null)),
        Err(e) => Err(e.to_string()),
    }
}

fn write_config(path: &Path, data: &[u8]) -> Result<(), String> {
    let target = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    match ssh::replace_private(&target, data) {
        Ok(()) => return Ok(()),
        Err(ssh::PrivateWrite::Failed(e)) => return Err(e.to_string()),
        Err(ssh::PrivateWrite::NotReplaceable(_)) => {}
    }
    std::fs::write(&target, data).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600)).ok();
    }
    Ok(())
}

#[tauri::command]
fn save_config(app: AppHandle, cfg: serde_json::Value) -> Result<(), String> {
    let data = serde_json::to_vec_pretty(&cfg).map_err(|e| e.to_string())?;
    write_config(&config_path(&app)?, &data)?;
    panels::notify_config_changed(&app);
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
) -> bool {
    term::open(app, state.terms.clone(), cfg, termId, cols, rows)
}

#[tauri::command]
fn term_attach(state: State<'_, AppState>, termId: String) -> Option<term::Attached> {
    term::attach(&state.terms, &termId)
}

#[tauri::command]
fn term_write(state: State<'_, AppState>, termId: String, data: String) -> Result<(), String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| e.to_string())?;
    if let Some(t) = state.terms.lock().unwrap().get(&termId) {
        t.send(TermMsg::Data(bytes));
    }
    Ok(())
}

#[tauri::command]
fn term_resize(state: State<'_, AppState>, termId: String, cols: u32, rows: u32) {
    if let Some(t) = state.terms.lock().unwrap().get(&termId) {
        t.send(TermMsg::Resize(cols, rows));
    }
}

#[tauri::command]
fn term_close(state: State<'_, AppState>, termId: String) {
    term::close(&state.terms, &termId);
}

#[tauri::command]
fn term_prune(state: State<'_, AppState>, keep: Vec<String>) -> usize {
    term::prune(&state.terms, &keep)
}

#[tauri::command]
fn disconnect_server(state: State<'_, AppState>, serverId: String, cfg: Option<ServerCfg>) {
    ssh::set_current_key(&serverId, cfg.as_ref().map(ssh::conn_key));
    ssh::purge_server(&mut state.controls.lock().unwrap(), &serverId);
    ssh::purge_server(&mut state.owners.lock().unwrap(), &serverId);
    ssh::drop_detached(&serverId);
    ssh::clear_secret(&serverId);
}

static CLOSER: Mutex<close_flow::Tracker> = Mutex::new(close_flow::Tracker::new());

fn show_main(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        win.show().ok();
        win.unminimize().ok();
        win.set_focus().ok();
    }
}

fn request_close(app: &AppHandle, req: close_flow::Req) {
    use close_flow::{Begin, Fallback, Req};
    let begin = CLOSER.lock().unwrap().begin(req, std::time::Instant::now());
    let Begin::Ask(id) = begin else {
        exit_app(app);
        return;
    };
    if req == Req::Quit {
        show_main(app);
    }
    let _ = app.emit_to(panels::MAIN, if req == Req::Quit { "app-quit" } else { "app-close" }, id);
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(close_flow::ACK_WAIT);
        let fallback = CLOSER.lock().unwrap().expire(id);
        match fallback {
            Some(Fallback::Hide) => {
                if let Some(win) = app.get_webview_window("main") {
                    win.hide().ok();
                }
            }
            Some(Fallback::Exit) => exit_app(&app),
            None => {}
        }
    });
}

#[tauri::command]
fn close_ack(id: u64) {
    CLOSER.lock().unwrap().ack(id);
}

#[tauri::command]
fn close_done() {
    CLOSER.lock().unwrap().done();
}

#[tauri::command]
fn hide_main_window(window: tauri::WebviewWindow) {
    CLOSER.lock().unwrap().done();
    window.hide().ok();
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    exit_app(&app);
}

fn exit_app(app: &AppHandle) {
    panels::close_all(app);
    term::close_all(&app.state::<AppState>().terms);
    app.exit(0);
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
            "quit" => request_close(app, close_flow::Req::Quit),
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
            let label = window.label();
            if panels::is_panel(label) {
                if matches!(event, tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed) {
                    panels::on_closed(window.app_handle(), label);
                }
            } else if label == panels::MAIN {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    request_close(window.app_handle(), close_flow::Req::Close);
                }
            }
        })
        .manage(AppState {
            controls: Arc::new(Mutex::new(HashMap::new())),
            owners: Arc::new(Mutex::new(HashMap::new())),
            terms: Arc::new(Mutex::new(HashMap::new())),
        })
        .manage(panels::Panels::new())
        .invoke_handler(tauri::generate_handler![
            close_ack,
            close_done,
            hide_main_window,
            quit_app,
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
            sftp_chmod,
            sftp_mkdir,
            sftp_inspect,
            sftp_tree_manifest,
            local_tree_manifest,
            sftp_hash_files,
            local_hash_files,
            sftp_stat,
            sftp_remove,
            sftp_make_dir,
            sftp_create_file,
            sftp_move,
            sftp_copy,
            local_inspect,
            local_stat,
            local_remove,
            local_trash,
            local_make_dir,
            local_create_file,
            local_move,
            local_copy,
            local_read_text,
            local_write_text,
            op_cancel,
            local_list,
            home_dir,
            load_config,
            save_config,
            term_open,
            term_attach,
            term_write,
            term_resize,
            term_close,
            term_prune,
            disconnect_server,
            panels::panel_detach,
            panels::panel_info,
            panels::panel_list,
            panels::panel_return,
            panels::panel_close_server,
            panels::panel_focus,
            panels::metrics_publish,
            panels::metrics_snapshot
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| match event {
            tauri::RunEvent::ExitRequested { api, code: None, .. } => {
                api.prevent_exit();
                request_close(app, close_flow::Req::Quit);
            }
            tauri::RunEvent::Exit => {
                panels::close_all(app);
                term::close_all(&app.state::<AppState>().terms);
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => show_main(app),
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("nimbus-main-{}-{}", name, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn config_survives_a_rewrite_and_unreadable_files_are_not_taken_for_empty() {
        let d = scratch("config");
        let p = d.join("config.json");
        assert_eq!(read_config(&p).unwrap(), serde_json::json!(null));
        write_config(&p, br#"{"servers":[1]}"#).unwrap();
        write_config(&p, br#"{"servers":[1,2]}"#).unwrap();
        assert_eq!(read_config(&p).unwrap()["servers"][1], 2);
        assert_eq!(std::fs::read_dir(&d).unwrap().count(), 1);
        std::fs::create_dir(d.join("config.json.tmp")).unwrap();
        assert!(write_config(&p, b"{}").is_err());
        assert_eq!(read_config(&p).unwrap()["servers"][1], 2);
        std::fs::write(&p, b"{\"servers\":").unwrap();
        assert!(read_config(&p).is_err());
        std::fs::write(&p, [0xff, 0xfe, 0x00]).unwrap();
        assert!(read_config(&p).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[cfg(unix)]
    #[test]
    fn config_keeps_a_symlink_and_private_mode() {
        use std::os::unix::fs::PermissionsExt;
        let d = scratch("config-link");
        let real = d.join("real.json");
        let link = d.join("config.json");
        std::fs::write(&real, b"{}").unwrap();
        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o644)).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        write_config(&link, br#"{"a":1}"#).unwrap();
        assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert_eq!(read_config(&real).unwrap()["a"], 1);
        assert_eq!(std::fs::metadata(&real).unwrap().permissions().mode() & 0o777, 0o600);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn dir_result_reports_total_only_when_known() {
        let none = serde_json::to_value(DirResult::default()).unwrap();
        assert!(none.get("total").is_none());
        let some = serde_json::to_value(DirResult { total: Some(0), ..DirResult::default() }).unwrap();
        assert_eq!(some["total"], 0);
    }

    #[test]
    fn count_counts_files_in_nested_folders() {
        let d = scratch("count");
        std::fs::create_dir_all(d.join("a/b")).unwrap();
        std::fs::write(d.join("x"), b"1").unwrap();
        std::fs::write(d.join("a/y"), b"2").unwrap();
        std::fs::write(d.join("a/b/z"), b"3").unwrap();
        assert_eq!(count_local_files(&d), 3);
        assert_eq!(local_kind(&d.join("a")), LocalKind::Dir);
        assert_eq!(local_kind(&d.join("x")), LocalKind::File);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[cfg(unix)]
    #[test]
    fn count_and_kind_do_not_follow_symlinks() {
        let d = scratch("links");
        let outside = scratch("outside");
        std::fs::write(outside.join("big"), b"1").unwrap();
        std::fs::write(outside.join("big2"), b"1").unwrap();
        std::fs::create_dir_all(d.join("real")).unwrap();
        std::fs::write(d.join("real/f"), b"1").unwrap();
        std::os::unix::fs::symlink(&outside, d.join("to-dir")).unwrap();
        std::os::unix::fs::symlink(outside.join("big"), d.join("to-file")).unwrap();
        std::os::unix::fs::symlink(&d, d.join("real/loop")).unwrap();
        std::os::unix::fs::symlink(d.join("nowhere"), d.join("dangling")).unwrap();
        assert_eq!(local_kind(&d.join("to-dir")), LocalKind::Link);
        assert_eq!(local_kind(&d.join("to-file")), LocalKind::Link);
        assert_eq!(local_kind(&d.join("dangling")), LocalKind::Link);
        assert_eq!(local_kind(&d.join("real/loop")), LocalKind::Link);
        assert_eq!(count_local_files(&d), 1);
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::remove_dir_all(&outside);
    }
}
