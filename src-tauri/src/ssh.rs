use base64::Engine;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use ssh2::Session;
use std::collections::HashMap;
pub use crate::exec_core::{ExecOut, Outcome, Retry, Wait};
use crate::conn_log::{self, Class, Stage};
use crate::exec_core::{run_exec, run_exec_pty, run_with_retry, DetachedStore, ExecChannel, MAX_DETACHED};
use std::io::Read;
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const SESSION_TIMEOUT_MS: u32 = 20000;
const EVICT_TIMEOUT_MS: u32 = 5000;

pub static KNOWN_HOSTS: OnceLock<PathBuf> = OnceLock::new();
static KNOWN_HOSTS_LOCK: Mutex<()> = Mutex::new(());

/// In-memory only, never persisted. Keys: server/jump id for connection
/// passphrase/password, "sudo:<id>" for sudo password.
static SECRETS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

fn secrets() -> &'static Mutex<HashMap<String, String>> {
    SECRETS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn set_secret(key: String, value: String) {
    secrets().lock().unwrap().insert(key, value);
}

pub fn get_secret(key: &str) -> Option<String> {
    secrets().lock().unwrap().get(key).cloned()
}

pub fn clear_secret(key: &str) {
    let mut m = secrets().lock().unwrap();
    m.remove(key);
    m.remove(&format!("sudo:{key}"));
}

pub fn fingerprint(sess: &Session) -> Result<String, String> {
    let hash = sess
        .host_key_hash(ssh2::HashType::Sha256)
        .ok_or("server did not present a host key")?;
    Ok(format!(
        "SHA256:{}",
        base64::engine::general_purpose::STANDARD_NO_PAD.encode(hash)
    ))
}

/// Persist a trusted fingerprint for `label`, replacing any existing line.
pub fn trust_host(label: &str, fp: &str) -> Result<(), String> {
    let Some(path) = KNOWN_HOSTS.get() else {
        return Ok(());
    };
    let _guard = KNOWN_HOSTS_LOCK.lock().unwrap();
    let content = std::fs::read_to_string(path).unwrap_or_default();
    let mut out = String::new();
    for line in content.lines() {
        if line.split_once(' ').map(|(h, _)| h != label).unwrap_or(true) {
            out.push_str(line);
            out.push('\n');
        }
    }
    out.push_str(&format!("{label} {fp}\n"));
    write_private(path, out.as_bytes())
}

pub enum PrivateWrite {
    NotReplaceable(std::io::Error),
    Failed(std::io::Error),
}

pub fn write_private(path: &Path, data: &[u8]) -> Result<(), String> {
    replace_private(path, data).map_err(|e| match e {
        PrivateWrite::NotReplaceable(e) | PrivateWrite::Failed(e) => e.to_string(),
    })
}

pub fn replace_private(path: &Path, data: &[u8]) -> Result<(), PrivateWrite> {
    use std::io::{Error, ErrorKind, Write};
    let mut name = path
        .file_name()
        .ok_or_else(|| PrivateWrite::Failed(Error::new(ErrorKind::InvalidInput, "invalid path")))?
        .to_os_string();
    name.push(".tmp");
    let tmp = path.with_file_name(name);
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    std::fs::remove_file(&tmp).ok();
    let res = (|| {
        let mut f = opts.open(&tmp).map_err(|e| match e.kind() {
            ErrorKind::PermissionDenied => PrivateWrite::NotReplaceable(e),
            _ => PrivateWrite::Failed(e),
        })?;
        f.write_all(data).map_err(PrivateWrite::Failed)?;
        f.sync_all().map_err(PrivateWrite::Failed)?;
        drop(f);
        std::fs::rename(&tmp, path).map_err(PrivateWrite::NotReplaceable)
    })();
    if res.is_err() {
        std::fs::remove_file(&tmp).ok();
    }
    res
}

fn check_host_key(sess: &Session, label: &str) -> Result<(), String> {
    if KNOWN_HOSTS.get().is_none() {
        return Ok(());
    }
    let path = KNOWN_HOSTS.get().unwrap();
    let fp = fingerprint(sess)?;
    let _guard = KNOWN_HOSTS_LOCK.lock().unwrap();
    let content = std::fs::read_to_string(path).unwrap_or_default();
    for line in content.lines() {
        if let Some((h, known)) = line.split_once(' ') {
            if h == label {
                if known == fp {
                    return Ok(());
                }
                // Machine-parseable: frontend shows accept/reject dialog.
                return Err(format!("HOSTKEY_MISMATCH\t{label}\t{known}\t{fp}"));
            }
        }
    }
    // First contact (TOFU): trust and record silently.
    drop(_guard);
    trust_host(label, &fp)
}

/// Detect whether a private key file is passphrase-encrypted, so we can prompt
/// before ssh2 fails opaquely.
fn key_encrypted(path: &str) -> bool {
    let Ok(content) = std::fs::read_to_string(path) else {
        return false;
    };
    if content.contains("ENCRYPTED") {
        return true;
    }
    if content.contains("OPENSSH PRIVATE KEY") {
        let b64: String = content
            .lines()
            .filter(|l| !l.contains("-----"))
            .collect::<String>();
        if let Ok(raw) = base64::engine::general_purpose::STANDARD.decode(b64.trim()) {
            const MAGIC: &[u8] = b"openssh-key-v1\0";
            if raw.len() > MAGIC.len() + 4 && raw.starts_with(MAGIC) {
                let off = MAGIC.len();
                let len =
                    u32::from_be_bytes([raw[off], raw[off + 1], raw[off + 2], raw[off + 3]]) as usize;
                if off + 4 + len <= raw.len() {
                    let cipher = &raw[off + 4..off + 4 + len];
                    return cipher != b"none";
                }
            }
        }
    }
    false
}

pub type ControlMap = Arc<Mutex<HashMap<String, Arc<Mutex<Option<Session>>>>>>;
pub type OwnersMap = Arc<Mutex<HashMap<String, HashMap<u32, String>>>>;

fn default_auth() -> String {
    "key".into()
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JumpCfg {
    pub host: String,
    pub port: u16,
    pub user: String,
    #[serde(default)]
    pub key_path: String,
    #[serde(default = "default_auth")]
    pub auth: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerCfg {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    #[serde(default)]
    pub key_path: String,
    #[serde(default = "default_auth")]
    pub auth: String,
    #[serde(default)]
    pub jump: Option<JumpCfg>,
}


pub fn expand_tilde(p: &str) -> String {
    if let Some(rest) = p.strip_prefix("~") {
        let home = std::env::var("HOME")
            .or_else(|_| std::env::var("USERPROFILE"))
            .unwrap_or_default();
        format!("{}{}", home, rest)
    } else {
        p.to_string()
    }
}

fn stage_of(jump: bool, s: Stage) -> Stage {
    if jump {
        Stage::Jump
    } else {
        s
    }
}

fn tcp_connect(sid: &str, jump: bool, host: &str, port: u16) -> Result<TcpStream, String> {
    let sock = (host, port)
        .to_socket_addrs()
        .map_err(|e| {
            conn_log::event(stage_of(jump, Stage::Resolve), Class::Dns, sid);
            format!("resolve {host}: {e}")
        })?
        .next()
        .ok_or_else(|| {
            conn_log::event(stage_of(jump, Stage::Resolve), Class::Dns, sid);
            format!("cannot resolve {host}")
        })?;
    let tcp = TcpStream::connect_timeout(&sock, Duration::from_secs(8)).map_err(|e| {
        conn_log::event_err(stage_of(jump, Stage::Tcp), &e.to_string(), sid);
        format!("connect {host}:{port}: {e}")
    })?;
    tcp.set_nodelay(true).ok();
    conn_log::event(stage_of(jump, Stage::Tcp), Class::Ok, sid);
    Ok(tcp)
}

/// libssh2 can't parse the modern OpenSSH private-key container. Decode it with
/// a pure-Rust parser and re-encode as PKCS#8 PEM, which libssh2/OpenSSL reads.
/// Returns None for keys already in a PEM form libssh2 handles directly.
fn key_to_pem(path: &str, passphrase: Option<&str>) -> Option<String> {
    let content = std::fs::read_to_string(path).ok()?;
    if !content.contains("OPENSSH PRIVATE KEY") {
        return None;
    }
    use pkcs8::{EncodePrivateKey, LineEnding};
    use ssh_key::private::KeypairData;
    let key = ssh_key::PrivateKey::from_openssh(content.as_bytes()).ok()?;
    let key = if key.is_encrypted() {
        key.decrypt(passphrase.unwrap_or("").as_bytes()).ok()?
    } else {
        key
    };
    match key.key_data() {
        KeypairData::Rsa(r) => {
            let sk = rsa::RsaPrivateKey::try_from(r).ok()?;
            Some(sk.to_pkcs8_pem(LineEnding::LF).ok()?.to_string())
        }
        KeypairData::Ed25519(e) => {
            let sk = ed25519_dalek::SigningKey::from_bytes(&e.private.to_bytes());
            Some(sk.to_pkcs8_pem(LineEnding::LF).ok()?.to_string())
        }
        _ => None,
    }
}

struct AuthParams<'a> {
    sid: &'a str,
    jump: bool,
    user: &'a str,
    auth: &'a str,
    key_path: &'a str,
    secret_key: &'a str,
    label: &'a str,
}

fn session_over(tcp: TcpStream, p: AuthParams) -> Result<Session, String> {
    let mut sess = Session::new().map_err(|e| e.to_string())?;
    sess.set_tcp_stream(tcp);
    sess.set_timeout(SESSION_TIMEOUT_MS);
    sess.handshake().map_err(|e| {
        conn_log::event_err(stage_of(p.jump, Stage::Handshake), &e.to_string(), p.sid);
        format!("handshake: {e}")
    })?;
    sess.set_keepalive(true, 15);
    conn_log::event(stage_of(p.jump, Stage::Handshake), Class::Ok, p.sid);
    check_host_key(&sess, p.label).map_err(|e| {
        conn_log::event_err(stage_of(p.jump, Stage::HostKey), &e, p.sid);
        e
    })?;
    conn_log::event(stage_of(p.jump, Stage::HostKey), Class::Ok, p.sid);

    let secret = get_secret(p.secret_key);
    let mut last_err = String::new();

    match p.auth {
        "password" => {
            let Some(pw) = secret else {
                return Err(format!("AUTH_PASSWORD_REQUIRED\t{}", p.secret_key));
            };
            if let Err(e) = sess.userauth_password(p.user, &pw) {
                return Err(format!("AUTH_PASSWORD_WRONG\t{}\t{e}", p.secret_key));
            }
        }
        "agent" => {
            sess.userauth_agent(p.user).map_err(|e| e.to_string())?;
        }
        _ => {
            let key = expand_tilde(p.key_path.trim());
            if key.is_empty() {
                sess.userauth_agent(p.user).map_err(|e| e.to_string())?;
            } else {
                let encrypted = key_encrypted(&key);
                if encrypted && secret.is_none() {
                    return Err(format!("AUTH_PASSPHRASE_REQUIRED\t{}", p.secret_key));
                }
                let pem = key_to_pem(&key, secret.as_deref());
                let res = match &pem {
                    Some(pem) => sess.userauth_pubkey_memory(p.user, None, pem, None),
                    None => sess.userauth_pubkey_file(p.user, None, Path::new(&key), secret.as_deref()),
                };
                if let Err(e) = res {
                    last_err = e.to_string();
                }
                if !sess.authenticated() && !encrypted {
                    if let Err(e) = sess.userauth_agent(p.user) {
                        if last_err.is_empty() {
                            last_err = e.to_string();
                        }
                    }
                }
                if !sess.authenticated() && encrypted {
                    return Err(format!("AUTH_PASSPHRASE_WRONG\t{}", p.secret_key));
                }
            }
        }
    }

    if !sess.authenticated() {
        conn_log::event(stage_of(p.jump, Stage::Auth), Class::Auth, p.sid);
        return Err(format!("auth failed: {last_err}"));
    }
    conn_log::event(stage_of(p.jump, Stage::Auth), Class::Ok, p.sid);
    Ok(sess)
}

fn tunnel_via_jump(sid: &str, jump: &JumpCfg, target_host: &str, target_port: u16) -> Result<TcpStream, String> {
    use std::io::{ErrorKind, Write};
    use std::net::TcpListener;

    let jtcp = tcp_connect(sid, true, &jump.host, jump.port)?;
    let jlabel = format!("{}:{}", jump.host, jump.port);
    let jsess = session_over(
        jtcp,
        AuthParams {
            sid,
            jump: true,
            user: &jump.user,
            auth: &jump.auth,
            key_path: &jump.key_path,
            secret_key: &format!("jump:{jlabel}"),
            label: &jlabel,
        },
    )
    .map_err(|e| format!("jump {}: {e}", jump.host))?;
    let mut channel = jsess
        .channel_direct_tcpip(target_host, target_port, None)
        .map_err(|e| format!("jump tunnel: {e}"))?;

    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let addr = listener.local_addr().map_err(|e| e.to_string())?;

    std::thread::spawn(move || {
        let (mut local, _) = match listener.accept() {
            Ok(v) => v,
            Err(_) => return,
        };
        drop(listener);
        local.set_nodelay(true).ok();
        local.set_nonblocking(true).ok();
        jsess.set_blocking(false);
        let mut buf = [0u8; 32768];
        let mut to_local: Vec<u8> = Vec::new();
        let mut to_remote: Vec<u8> = Vec::new();
        let mut local_eof = false;
        loop {
            let mut progress = false;
            if to_local.is_empty() {
                match channel.read(&mut buf) {
                    Ok(0) => {
                        if to_remote.is_empty() {
                            return;
                        }
                    }
                    Ok(n) => {
                        to_local.extend_from_slice(&buf[..n]);
                        progress = true;
                    }
                    Err(e) if e.kind() == ErrorKind::WouldBlock => {}
                    Err(_) => return,
                }
            }
            if !to_local.is_empty() {
                match local.write(&to_local) {
                    Ok(n) if n > 0 => {
                        to_local.drain(..n);
                        progress = true;
                    }
                    Ok(_) => {}
                    Err(e) if e.kind() == ErrorKind::WouldBlock => {}
                    Err(_) => return,
                }
            }
            if !local_eof && to_remote.is_empty() {
                match local.read(&mut buf) {
                    Ok(0) => local_eof = true,
                    Ok(n) => {
                        to_remote.extend_from_slice(&buf[..n]);
                        progress = true;
                    }
                    Err(e) if e.kind() == ErrorKind::WouldBlock => {}
                    Err(_) => return,
                }
            }
            if !to_remote.is_empty() {
                match channel.write(&to_remote) {
                    Ok(n) if n > 0 => {
                        to_remote.drain(..n);
                        progress = true;
                    }
                    Ok(_) => {}
                    Err(e) if e.kind() == ErrorKind::WouldBlock => {}
                    Err(_) => return,
                }
            }
            if channel.eof() && to_local.is_empty() {
                return;
            }
            if local_eof && to_remote.is_empty() {
                channel.send_eof().ok();
                return;
            }
            if !progress {
                std::thread::sleep(Duration::from_millis(4));
            }
        }
    });

    TcpStream::connect_timeout(&addr, Duration::from_secs(5)).map_err(|e| e.to_string())
}

pub fn connect(cfg: &ServerCfg) -> Result<Session, String> {
    let tcp = match &cfg.jump {
        Some(jump) => tunnel_via_jump(&cfg.id, jump, &cfg.host, cfg.port)?,
        None => tcp_connect(&cfg.id, false, &cfg.host, cfg.port)?,
    };
    session_over(
        tcp,
        AuthParams {
            sid: &cfg.id,
            jump: false,
            user: &cfg.user,
            auth: &cfg.auth,
            key_path: &cfg.key_path,
            secret_key: &cfg.id,
            label: &format!("{}:{}", cfg.host, cfg.port),
        },
    )
}

pub const WAIT_SHORT: Wait = Wait {
    idle: Duration::from_secs(25),
    total: Duration::from_secs(25),
};
pub const WAIT_OWNERS: Wait = Wait {
    idle: Duration::from_secs(3),
    total: Duration::from_secs(3),
};
pub const WAIT_LONG: Wait = Wait {
    idle: Duration::from_secs(300),
    total: Duration::from_secs(3600),
};

struct Detached {
    sess: Session,
    ch: ssh2::Channel,
}

fn close_now(mut d: Detached) {
    d.sess.set_blocking(true);
    d.sess.set_timeout(EVICT_TIMEOUT_MS);
    d.ch.close().ok();
    d.ch.wait_close().ok();
    d.sess.set_timeout(SESSION_TIMEOUT_MS);
}

static DETACHED: Mutex<DetachedStore<Detached>> = Mutex::new(DetachedStore::new(MAX_DETACHED));

fn discard<T: Send + 'static>(items: T) {
    std::thread::spawn(move || drop(items));
}

pub fn drop_detached(id: &str) {
    let taken = DETACHED.lock().unwrap_or_else(|e| e.into_inner()).take_prefix(&pool_prefix(id));
    if !taken.is_empty() {
        discard(taken);
    }
}

struct SshChannel<'a> {
    ch: Option<ssh2::Channel>,
    sess: &'a Session,
    sid: Option<String>,
    start: Instant,
    backoff_ms: u64,
}

impl<'a> SshChannel<'a> {
    fn open(sess: &'a Session, sid: Option<&str>, pty: bool, cmd: &str) -> Result<SshChannel<'a>, String> {
        let mut ch = sess.channel_session().map_err(|e| e.to_string())?;
        if pty {
            ch.request_pty("dumb", None, Some((200, 50, 0, 0)))
                .map_err(|e| e.to_string())?;
        }
        let start = Instant::now();
        ch.exec(cmd).map_err(|e| e.to_string())?;
        sess.set_blocking(false);
        Ok(SshChannel { ch: Some(ch), sess, sid: sid.map(str::to_string), start, backoff_ms: 8 })
    }

    fn chan(&mut self) -> &mut ssh2::Channel {
        self.ch.as_mut().expect("channel released")
    }

    fn note_read(&mut self, r: &std::io::Result<usize>) {
        if matches!(r, Ok(n) if *n > 0) {
            self.backoff_ms = 8;
        }
    }
}

impl Drop for SshChannel<'_> {
    fn drop(&mut self) {
        self.sess.set_blocking(true);
    }
}

impl ExecChannel for SshChannel<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let r = self.chan().read(buf);
        self.note_read(&r);
        r
    }

    fn read_stderr(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let r = self.chan().stderr().read(buf);
        self.note_read(&r);
        r
    }

    fn write(&mut self, data: &[u8], budget: Duration) -> std::io::Result<()> {
        use std::io::{ErrorKind, Write};
        let deadline = Instant::now() + budget;
        let mut rest = data;
        while !rest.is_empty() {
            match self.chan().write(rest) {
                Ok(n) => rest = &rest[n..],
                Err(e) if e.kind() == ErrorKind::WouldBlock => {
                    if Instant::now() >= deadline {
                        return Err(ErrorKind::TimedOut.into());
                    }
                    std::thread::sleep(Duration::from_millis(8));
                }
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    fn wait_close(&mut self, budget: Duration) -> Result<(), String> {
        self.sess.set_blocking(true);
        self.sess.set_timeout(budget.as_millis().min(u32::MAX as u128) as u32);
        let r = self.chan().wait_close().map_err(|e| e.to_string());
        self.sess.set_timeout(SESSION_TIMEOUT_MS);
        r
    }

    fn exit_status(&mut self) -> Option<i32> {
        self.chan().exit_status().ok()
    }

    fn exit_signal(&mut self) -> bool {
        self.chan().exit_signal().map(|s| s.exit_signal.is_some()).unwrap_or(false)
    }

    fn close(&mut self) {
        self.sess.set_blocking(true);
        self.chan().close().ok();
    }

    fn detach(&mut self) {
        let Some(sid) = self.sid.as_deref() else { return };
        if let Some(ch) = self.ch.take() {
            let evicted = DETACHED
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(sid, Detached { sess: self.sess.clone(), ch });
            if let Some(old) = evicted {
                close_now(old);
            }
        }
    }

    fn elapsed(&self) -> Duration {
        self.start.elapsed()
    }

    fn pause(&mut self) {
        std::thread::sleep(Duration::from_millis(self.backoff_ms));
        self.backoff_ms = (self.backoff_ms * 2).min(50);
    }
}

pub fn exec(sess: &Session, sid: &str, cmd: &str, wait: Wait) -> Result<ExecOut, String> {
    let mut ch = SshChannel::open(sess, Some(sid), false, cmd)?;
    Ok(run_exec(&mut ch, wait))
}

pub struct SftpFs<'a>(pub &'a ssh2::Sftp);

fn fs_err(e: ssh2::Error) -> crate::atomic::FsErr {
    let (denied, definite) = match e.code() {
        ssh2::ErrorCode::SFTP(code) => (code == 3, !matches!(code, 6 | 7)),
        ssh2::ErrorCode::Session(_) => (false, false),
    };
    crate::atomic::FsErr { denied, definite, msg: e.to_string() }
}

struct RemoteSink(ssh2::File);

impl std::io::Write for RemoteSink {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        std::io::Write::write(&mut self.0, b)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        std::io::Write::flush(&mut self.0)
    }
}

impl crate::atomic::Sink for RemoteSink {
    fn sync(&mut self) -> std::io::Result<()> {
        match self.0.fsync() {
            Err(e) if !matches!(e.code(), ssh2::ErrorCode::SFTP(8)) => Err(std::io::Error::new(std::io::ErrorKind::Other, e.to_string())),
            _ => Ok(()),
        }
    }
}

impl crate::atomic::RemoteFs for SftpFs<'_> {
    fn create_tmp(&self, p: &Path, mode: u32) -> Result<Box<dyn crate::atomic::Sink>, crate::atomic::FsErr> {
        let flags = ssh2::OpenFlags::WRITE | ssh2::OpenFlags::CREATE | ssh2::OpenFlags::EXCLUSIVE;
        self.0
            .open_mode(p, flags, mode as i32, ssh2::OpenType::File)
            .map(|f| Box::new(RemoteSink(f)) as Box<dyn crate::atomic::Sink>)
            .map_err(fs_err)
    }

    fn open_trunc(&self, p: &Path) -> Result<Box<dyn crate::atomic::Sink>, crate::atomic::FsErr> {
        let flags = ssh2::OpenFlags::WRITE | ssh2::OpenFlags::CREATE | ssh2::OpenFlags::TRUNCATE;
        self.0
            .open_mode(p, flags, 0o644, ssh2::OpenType::File)
            .map(|f| Box::new(RemoteSink(f)) as Box<dyn crate::atomic::Sink>)
            .map_err(fs_err)
    }

    fn open_read(&self, p: &Path) -> Result<Box<dyn std::io::Read>, crate::atomic::FsErr> {
        self.0.open(p).map(|f| Box::new(f) as Box<dyn std::io::Read>).map_err(fs_err)
    }

    fn rename(&self, from: &Path, to: &Path) -> Result<(), String> {
        self.0.rename(from, to, Some(ssh2::RenameFlags::empty())).map_err(|e| e.to_string())
    }

    fn unlink(&self, p: &Path) -> Result<(), String> {
        self.0.unlink(p).map_err(|e| e.to_string())
    }

    fn kind(&self, p: &Path) -> crate::atomic::Kind {
        match self.0.stat(p) {
            Ok(s) if s.is_dir() => crate::atomic::Kind::Dir,
            Ok(_) => crate::atomic::Kind::File,
            Err(_) if self.0.lstat(p).is_ok() => crate::atomic::Kind::File,
            Err(_) => crate::atomic::Kind::Missing,
        }
    }

    fn is_link(&self, p: &Path) -> Result<bool, String> {
        match self.0.lstat(p) {
            Ok(s) => Ok(s.file_type().is_symlink()),
            Err(e) if matches!(e.code(), ssh2::ErrorCode::SFTP(2)) => Ok(false),
            Err(e) => Err(e.to_string()),
        }
    }
}

pub fn exec_checked(sess: &Session, cmd: &str, wait: Wait) -> Result<ExecOut, String> {
    let mut ch = SshChannel::open(sess, None, false, cmd)?;
    run_exec(&mut ch, wait).into_checked()
}

pub fn exec_pty(sess: &Session, sid: &str, sudo_key: &str, cmd: &str, wait: Wait) -> Result<ExecOut, String> {
    let mut rnd = [0u8; 8];
    rand::thread_rng().fill_bytes(&mut rnd);
    let label = format!(
        "nimbus-sudo-{}",
        rnd.iter().map(|b| format!("{b:02x}")).collect::<String>()
    );
    let mut ch = SshChannel::open(sess, Some(sid), true, &format!("export SUDO_PROMPT='{label}: '; {cmd}"))?;
    let sudo_pw = get_secret(&format!("sudo:{sudo_key}"));
    Ok(run_exec_pty(&mut ch, &label, sudo_pw.as_deref(), wait))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedHost {
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub key_path: String,
    pub proxy_jump: String,
}

/// Minimal ~/.ssh/config parser: explicit Host blocks with a HostName.
/// Wildcard-only patterns are skipped. ProxyJump is returned as a raw string.
pub fn parse_ssh_config() -> Vec<ParsedHost> {
    let path = expand_tilde("~/.ssh/config");
    let Ok(content) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    let mut hosts: Vec<ParsedHost> = Vec::new();
    let mut cur: Option<ParsedHost> = None;
    for raw in content.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let (kw, val) = match line.split_once(|c: char| c.is_whitespace() || c == '=') {
            Some((k, v)) => (k.to_ascii_lowercase(), v.trim().trim_start_matches('=').trim()),
            None => continue,
        };
        if kw == "host" {
            if let Some(h) = cur.take() {
                if !h.host.is_empty() {
                    hosts.push(h);
                }
            }
            let alias = val.split_whitespace().next().unwrap_or("").to_string();
            if alias.contains('*') || alias.contains('?') || alias.is_empty() {
                cur = None;
            } else {
                cur = Some(ParsedHost {
                    name: alias,
                    host: String::new(),
                    port: 22,
                    user: String::new(),
                    key_path: String::new(),
                    proxy_jump: String::new(),
                });
            }
            continue;
        }
        let Some(h) = cur.as_mut() else { continue };
        match kw.as_str() {
            "hostname" => h.host = val.to_string(),
            "port" => h.port = val.parse().unwrap_or(22),
            "user" => h.user = val.to_string(),
            "identityfile" => h.key_path = val.to_string(),
            "proxyjump" => h.proxy_jump = val.to_string(),
            _ => {}
        }
    }
    if let Some(h) = cur.take() {
        if !h.host.is_empty() {
            hosts.push(h);
        }
    }
    hosts
}

fn session_alive(sess: &Session) -> bool {
    sess.authenticated() && sess.keepalive_send().is_ok()
}

pub fn conn_key(cfg: &ServerCfg) -> String {
    let jump = cfg
        .jump
        .as_ref()
        .map(|j| format!("{}:{}:{}:{}:{}", j.host, j.port, j.user, j.auth, j.key_path))
        .unwrap_or_default();
    format!("{}|{}|{}|{}|{}|{}", cfg.host, cfg.port, cfg.user, cfg.auth, cfg.key_path, jump)
}

fn pool_prefix(id: &str) -> String {
    format!("{id}\u{1}")
}

pub fn pool_key(cfg: &ServerCfg) -> String {
    format!("{}{}", pool_prefix(&cfg.id), conn_key(cfg))
}

pub fn purge_server<V>(map: &mut HashMap<String, V>, id: &str) {
    let prefix = pool_prefix(id);
    map.retain(|k, _| !k.starts_with(&prefix));
}

static CURRENT: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);
const DELETED: &str = "\u{0}deleted";

pub fn check_key(map: &mut HashMap<String, String>, id: &str, key: &str) -> Result<(), String> {
    match map.get(id) {
        Some(k) if k != key => Err("CONN_CHANGED".into()),
        Some(_) => Ok(()),
        None => {
            map.insert(id.to_string(), key.to_string());
            Ok(())
        }
    }
}

pub fn set_current_key(id: &str, key: Option<String>) {
    let mut g = CURRENT.lock().unwrap_or_else(|e| e.into_inner());
    let map = g.get_or_insert_with(HashMap::new);
    match key {
        Some(k) => map.insert(id.to_string(), k),
        None => map.insert(id.to_string(), DELETED.to_string()),
    };
}

pub fn ensure_current(cfg: &ServerCfg) -> Result<(), String> {
    let mut g = CURRENT.lock().unwrap_or_else(|e| e.into_inner());
    check_key(g.get_or_insert_with(HashMap::new), &cfg.id, &conn_key(cfg))
}

pub fn with_session<T>(
    controls: &ControlMap,
    cfg: &ServerCfg,
    retry: Retry,
    f: impl Fn(&Session) -> Result<T, String>,
) -> Result<T, String> {
    let arc = {
        let key = pool_key(cfg);
        let mut map = controls.lock().unwrap();
        ensure_current(cfg)?;
        map.entry(key)
            .or_insert_with(|| Arc::new(Mutex::new(None)))
            .clone()
    };
    let mut guard = arc.lock().unwrap();
    run_with_retry(&mut guard, session_alive, || {
        ensure_current(cfg)?;
        connect(cfg)
    }, f, retry)
}

pub fn owners_for(
    owners: &OwnersMap,
    sess: &Session,
    server_id: &str,
) -> HashMap<u32, String> {
    {
        let cache = owners.lock().unwrap();
        if let Some(m) = cache.get(server_id) {
            return m.clone();
        }
    }
    let mut map = HashMap::new();
    if let Ok(res) = exec_checked(sess, "getent passwd 2>/dev/null | cut -d: -f1,3", WAIT_OWNERS) {
        for line in res.out.lines() {
            if let Some((name, uid)) = line.split_once(':') {
                if let Ok(uid) = uid.trim().parse::<u32>() {
                    map.insert(uid, name.to_string());
                }
            }
        }
    }
    owners
        .lock()
        .unwrap()
        .insert(server_id.to_string(), map.clone());
    map
}

pub fn perms_string(mode: u32, is_dir: bool, is_link: bool) -> String {
    let t = if is_link {
        'l'
    } else if is_dir {
        'd'
    } else {
        '-'
    };
    let mut s = String::with_capacity(10);
    s.push(t);
    for shift in [6u32, 3, 0] {
        let bits = (mode >> shift) & 7;
        s.push(if bits & 4 != 0 { 'r' } else { '-' });
        s.push(if bits & 2 != 0 { 'w' } else { '-' });
        s.push(if bits & 1 != 0 { 'x' } else { '-' });
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pool_is_keyed_by_connection_and_stale_generations_are_purged() {
        let a = ServerCfg {
            id: "s1".into(),
            name: "n".into(),
            host: "a.example".into(),
            port: 22,
            user: "u".into(),
            key_path: String::new(),
            auth: "key".into(),
            jump: None,
        };
        let b = ServerCfg { host: "b.example".into(), ..a.clone() };
        let renamed = ServerCfg { name: "other".into(), ..a.clone() };
        assert_ne!(pool_key(&a), pool_key(&b));
        assert_eq!(pool_key(&a), pool_key(&renamed));
        let mut map: HashMap<String, u8> = HashMap::new();
        map.insert(pool_key(&a), 1);
        map.insert(pool_key(&b), 3);
        map.insert("s2\u{1}x".into(), 2);
        purge_server(&mut map, "s1");
        assert_eq!(map.len(), 1);
        assert!(map.contains_key("s2\u{1}x"));
        let mut keys: HashMap<String, String> = HashMap::new();
        assert!(check_key(&mut keys, "s1", &conn_key(&a)).is_ok());
        assert!(check_key(&mut keys, "s1", &conn_key(&renamed)).is_ok());
        assert_eq!(check_key(&mut keys, "s1", &conn_key(&b)).unwrap_err(), "CONN_CHANGED");
        keys.insert("s1".into(), conn_key(&b));
        assert!(check_key(&mut keys, "s1", &conn_key(&b)).is_ok());
        assert!(check_key(&mut keys, "s1", &conn_key(&a)).is_err());
        set_current_key("s1", Some(conn_key(&a)));
        assert!(ensure_current(&a).is_ok());
        assert_eq!(ensure_current(&b).unwrap_err(), "CONN_CHANGED");
        set_current_key("s1", None);
        assert_eq!(ensure_current(&a).unwrap_err(), "CONN_CHANGED");
        assert_eq!(ensure_current(&b).unwrap_err(), "CONN_CHANGED");
        set_current_key("s1", Some(conn_key(&b)));
        assert!(ensure_current(&b).is_ok());
        assert_eq!(ensure_current(&a).unwrap_err(), "CONN_CHANGED");
    }

    #[test]
    fn write_private_replaces_atomically() {
        let mut rnd = [0u8; 8];
        rand::thread_rng().fill_bytes(&mut rnd);
        let dir = std::env::temp_dir().join(format!(
            "nimbus-test-{}",
            rnd.iter().map(|b| format!("{b:02x}")).collect::<String>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("secret.json");
        write_private(&path, b"one").unwrap();
        write_private(&path, b"two").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"two");
        assert!(!dir.join("secret.json.tmp").exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        std::fs::remove_dir_all(&dir).ok();
    }
}
