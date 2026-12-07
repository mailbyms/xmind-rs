//! Cross-process exclusive-open guard.
//!
//! When a document is opened we hold an OS advisory lock on a small sidecar
//! file in the app data directory.  The lock belongs to the process (not to a
//! file on disk that could go stale): a second instance trying to open the
//! same document fails immediately, and a crash or normal exit releases the
//! lock automatically.  The lock file name is derived from the canonical path,
//! so `./a.xmind`, `C:\dir\a.xmind` and a symlink to it all resolve to one key.

use std::collections::hash_map::DefaultHasher;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};

/// A held exclusive-open lock. Dropping it releases the OS lock.
#[derive(Debug)]
pub struct OpenLock {
    pub key: u64,
    /// The locked document, kept for diagnostics and state snapshots.
    pub path: PathBuf,
    // Kept alive for the whole time the document is open.
    _guard: File,
}

/// Stable key for a document path. `canonicalize` resolves `..` and symlinks;
/// when the file does not exist yet (save-as) we fall back to an absolute path
/// without touching the filesystem.
///
/// Windows and (by default) macOS filesystems are case-insensitive, so
/// `Map.xmind` and `map.xmind` are the *same* document and must share one key;
/// `realpath` keeps whatever casing the caller typed. On Linux paths stay
/// case-sensitive. A case-sensitive APFS/HFS+ volume would therefore report a
/// false "already open" instead of allowing two spellings — erring towards
/// locked is the safe direction, since a missed lock means two editors on one
/// file.
pub fn lock_key(path: &Path) -> u64 {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| {
        if path.is_absolute() {
            path.to_path_buf()
        } else {
            std::env::current_dir()
                .unwrap_or_default()
                .join(path)
        }
    });
    let text = resolved.to_string_lossy().replace('\\', "/");
    #[cfg(any(windows, target_os = "macos"))]
    let text = text.to_lowercase();
    let mut hasher = DefaultHasher::new();
    text.hash(&mut hasher);
    hasher.finish()
}

impl OpenLock {
    /// Try to take the lock for `target`. `Err` means another instance already
    /// has this document open.
    pub fn try_acquire(dir: &Path, target: &Path) -> Result<Self, String> {
        let key = lock_key(target);
        let file = OpenOptions::new()
            .create(true)
            .write(true)
            .open(dir.join(format!("{key:016x}.lock")))
            .map_err(|e| format!("无法创建文件锁：{e}"))?;
        match file.try_lock() {
            Ok(()) => Ok(Self {
                key,
                path: target.to_path_buf(),
                _guard: file,
            }),
            Err(TryLockError::WouldBlock) => {
                Err(format!("文件已在另一个窗口中打开：{}", target.display()))
            }
            Err(TryLockError::Error(e)) => Err(format!("文件锁定失败：{e}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sandbox(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("xmind-rs-lock-{name}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn second_holder_is_rejected_until_the_first_is_dropped() {
        let dir = sandbox("exclusive");
        let target = dir.join("doc.xmind");
        let first = OpenLock::try_acquire(&dir, &target).expect("first lock");
        let second = OpenLock::try_acquire(&dir, &target);
        assert!(second.is_err(), "a second holder must be rejected");
        assert!(second.unwrap_err().contains("另一个窗口"));
        drop(first);
        assert!(OpenLock::try_acquire(&dir, &target).is_ok(), "lock released on drop");
    }

    #[test]
    fn path_aliases_share_the_same_key() {
        let dir = sandbox("aliases");
        let target = dir.join("alias.xmind");
        fs::write(&target, b"xmind").unwrap();
        let direct = lock_key(&target);
        let relative = lock_key(Path::new("./alias.xmind"));
        // The test runs with CWD at the crate root, so use a path that really
        // resolves to the same file through `..`.
        let dotted = lock_key(&dir.join("sub/../alias.xmind"));
        assert_eq!(direct, dotted);
        assert_ne!(direct, relative);
    }

    #[test]
    fn different_files_can_be_held_at_once() {
        let dir = sandbox("distinct");
        let a = OpenLock::try_acquire(&dir, &dir.join("a.xmind")).unwrap();
        let b = OpenLock::try_acquire(&dir, &dir.join("b.xmind")).unwrap();
        assert_ne!(a.key, b.key);
    }

    /// Windows / macOS default filesystems ignore case: two spellings of one
    /// file must not both be opened.
    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn case_variants_share_the_same_key() {
        let dir = sandbox("case");
        let target = dir.join("Case.xmind");
        fs::write(&target, b"xmind").unwrap();
        assert_eq!(lock_key(&target), lock_key(&dir.join("case.xmind")));
    }

    #[test]
    fn a_failed_acquire_does_not_release_the_current_lock() {
        let dir = sandbox("failure");
        let target = dir.join("busy.xmind");
        let first = OpenLock::try_acquire(&dir, &target).unwrap();
        assert!(OpenLock::try_acquire(&dir, &target).is_err());
        // Still held after the failed attempt.
        assert!(OpenLock::try_acquire(&dir, &target).is_err());
        drop(first);
        assert!(OpenLock::try_acquire(&dir, &target).is_ok());
    }

    #[test]
    fn held_lock_tracks_its_target() {
        let dir = sandbox("metadata");
        let target = dir.join("meta.xmind");
        let lock = OpenLock::try_acquire(&dir, &target).unwrap();
        assert_eq!(lock.key, lock_key(&target));
        assert_eq!(lock.path, target);
    }
}
