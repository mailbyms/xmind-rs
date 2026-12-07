//! Cross-process focus hand-off.
//!
//! The exclusive-open guard in [`crate::file_lock`] keeps two instances from
//! editing one document, but a rejected launch must not silently leave the user
//! staring at a blank "未命名" map — the obvious intent of double-clicking the
//! file is to *see* that document.  So while an instance holds a document it
//! advertises a loopback endpoint next to the lock:
//!
//! ```text
//! <data>/locks/<key>.focus   ->   "<port> <token>"
//! ```
//!
//! The second instance connects, says `focus <token>`, and the holder raises
//! its own window (`show` → `unminimize` → `set_focus`, which tao turns into a
//! `SetForegroundWindow` with the usual foreground-lock workaround).  The token
//! makes sure we never act on a stale port that some unrelated process has
//! since reused.  TCP on 127.0.0.1 is used because it behaves the same on
//! Windows, macOS and Linux and needs no extra dependency.

use crate::file_lock::lock_key;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

/// Returned by `doc_open` when the file belongs to another instance and that
/// instance has been raised. The frontend treats it as "nothing to open here"
/// rather than as an error to report.
pub const FOCUSED_ELSEWHERE: &str = "FOCUSED_ELSEWHERE";

const CONNECT_TIMEOUT: Duration = Duration::from_millis(400);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_millis(600);
const POLL_INTERVAL: Duration = Duration::from_millis(30);
/// How long a rejected launch keeps retrying: the holder writes its endpoint
/// right after taking the lock, so a start-up race resolves in a few ms.
const RETRY: Duration = Duration::from_millis(700);

/// The endpoint an instance publishes while it holds a document.
pub struct FocusServer {
    key: u64,
    port: u16,
    token: String,
    file: PathBuf,
    stop: Arc<AtomicBool>,
    /// Dropped (never joined) on purpose: joining could block the UI thread
    /// while the worker is waiting for a main-thread window call.
    _worker: Option<JoinHandle<()>>,
}

impl FocusServer {
    /// Start listening for "raise your window" requests for `key`.
    pub fn start(dir: &Path, key: u64, raise: impl Fn() + Send + 'static) -> Result<Self, String> {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .map_err(|e| format!("无法监听窗口唤醒端口：{e}"))?;
        listener
            .set_nonblocking(true)
            .map_err(|e| format!("无法设置窗口唤醒端口：{e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("无法读取窗口唤醒端口：{e}"))?
            .port();
        let token = uuid::Uuid::new_v4().simple().to_string();
        let file = focus_file(dir, key);
        fs::write(&file, format!("{port} {token}"))
            .map_err(|e| format!("无法写入窗口唤醒信息：{e}"))?;

        let stop = Arc::new(AtomicBool::new(false));
        let worker_stop = Arc::clone(&stop);
        let worker_token = token.clone();
        let worker = thread::Builder::new()
            .name(format!("focus-{key:016x}"))
            .spawn(move || serve(listener, worker_stop, worker_token, raise))
            .map_err(|e| format!("无法启动窗口唤醒线程：{e}"))?;

        Ok(Self {
            key,
            port,
            token,
            file,
            stop,
            _worker: Some(worker),
        })
    }

    /// The document this endpoint answers for.
    pub fn key(&self) -> u64 {
        self.key
    }
}

impl Drop for FocusServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        // Only remove the file if it is still ours: a server started later for
        // the same document may already have replaced it.
        let ours = format!("{} {}", self.port, self.token);
        if fs::read_to_string(&self.file).is_ok_and(|text| text.trim() == ours) {
            let _ = fs::remove_file(&self.file);
        }
    }
}

fn focus_file(dir: &Path, key: u64) -> PathBuf {
    dir.join(format!("{key:016x}.focus"))
}

fn serve(listener: TcpListener, stop: Arc<AtomicBool>, token: String, raise: impl Fn()) {
    while !stop.load(Ordering::Relaxed) {
        match listener.accept() {
            Ok((stream, _)) => {
                // Acknowledge only after the window was actually raised, so the
                // caller can rely on "ok" meaning "the user can see it now".
                if let Some(mut stream) = authorize(stream, &token) {
                    raise();
                    let _ = stream.write_all(b"ok\n");
                    let _ = stream.flush();
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(POLL_INTERVAL);
            }
            Err(_) => thread::sleep(POLL_INTERVAL),
        }
    }
}

/// Read the one-line request and hand the stream back when the token matches.
fn authorize(mut stream: TcpStream, token: &str) -> Option<TcpStream> {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(HANDSHAKE_TIMEOUT));
    let _ = stream.set_write_timeout(Some(HANDSHAKE_TIMEOUT));
    let mut request = String::new();
    let mut buffer = [0u8; 64];
    while !request.contains('\n') && request.len() < 63 {
        match stream.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => request.push_str(&String::from_utf8_lossy(&buffer[..read])),
            Err(_) => return None,
        }
    }
    let expected = format!("focus {token}");
    (request.trim() == expected).then_some(stream)
}

/// Ask the instance that holds `target` to raise its window.
///
/// `true` means the holder answered, i.e. the window is in front. `false`
/// covers every other case (no holder, stale endpoint, unresponsive window),
/// and the caller then falls back to its normal "cannot open" path.
pub fn raise_owner(dir: &Path, target: &Path) -> bool {
    let file = focus_file(dir, lock_key(target));
    let deadline = std::time::Instant::now() + RETRY;
    loop {
        if try_raise(&file) {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(60));
    }
}

fn try_raise(file: &Path) -> bool {
    let Ok(text) = fs::read_to_string(file) else {
        return false;
    };
    let mut parts = text.split_whitespace();
    let (Some(port), Some(token)) = (parts.next(), parts.next()) else {
        return false;
    };
    let Ok(port) = port.parse::<u16>() else {
        return false;
    };
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&address, CONNECT_TIMEOUT) else {
        return false;
    };
    let _ = stream.set_write_timeout(Some(HANDSHAKE_TIMEOUT));
    let _ = stream.set_read_timeout(Some(HANDSHAKE_TIMEOUT));
    if stream
        .write_all(format!("focus {token}\n").as_bytes())
        .is_err()
    {
        return false;
    }
    let mut ack = [0u8; 8];
    matches!(stream.read(&mut ack), Ok(read) if ack[..read] == *b"ok\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn sandbox(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("xmind-rs-focus-{name}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn holder_is_told_to_raise_its_window() {
        let dir = sandbox("raise");
        let target = dir.join("doc.xmind");
        let hits = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&hits);
        let server = FocusServer::start(&dir, lock_key(&target), move || {
            counter.fetch_add(1, Ordering::SeqCst);
        })
        .unwrap();

        assert!(raise_owner(&dir, &target));
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        drop(server);
        assert!(!dir.join(format!("{:016x}.focus", lock_key(&target))).exists());
    }

    #[test]
    fn a_wrong_token_is_ignored() {
        let dir = sandbox("token");
        let target = dir.join("doc.xmind");
        let hits = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&hits);
        let _server = FocusServer::start(&dir, lock_key(&target), move || {
            counter.fetch_add(1, Ordering::SeqCst);
        })
        .unwrap();

        let file = dir.join(format!("{:016x}.focus", lock_key(&target)));
        let text = fs::read_to_string(&file).unwrap();
        let port: u16 = text.split_whitespace().next().unwrap().parse().unwrap();
        let mut stream =
            TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), CONNECT_TIMEOUT)
                .unwrap();
        stream.write_all(b"focus not-the-token\n").unwrap();
        let mut ack = [0u8; 8];
        let _ = stream.read(&mut ack);
        assert_eq!(hits.load(Ordering::SeqCst), 0, "wrong token must not raise");
    }

    #[test]
    fn no_endpoint_means_no_hand_off() {
        let dir = sandbox("missing");
        assert!(!raise_owner(&dir, &dir.join("never-opened.xmind")));
    }

    #[test]
    fn stale_endpoint_is_reported_as_failure() {
        let dir = sandbox("stale");
        let target = dir.join("doc.xmind");
        // Port 1 is never a listening loopback service.
        fs::write(focus_file(&dir, lock_key(&target)), "1 deadbeef").unwrap();
        assert!(!raise_owner(&dir, &target));
    }
}
