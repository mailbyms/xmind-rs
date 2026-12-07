//! Startup command-line handling.
//!
//! Windows Explorer's "Open with" launches the exe with the selected file as
//! an argument. The app used to ignore every argument and always painted a
//! clean document, so the startup file is captured here and surfaced through
//! `app_info` once the WebView is ready to call `doc_open`.
//!
//! Linux desktop entries normally pass `%U`, i.e. `file:///home/me/map.xmind`
//! rather than a path, and macOS scripts can do the same; URLs are converted
//! back to paths here so all three platforms behave identically.

use std::{
    env,
    ffi::OsStr,
    path::{Path, PathBuf},
};

// Keep in sync with the filters in the frontend open dialog.
const OPENABLE_EXTENSIONS: &[&str] = &["xmind", "json", "md", "txt", "opml"];

/// First existing, openable file passed on the command line, if any.
pub fn startup_file() -> Option<PathBuf> {
    first_openable(env::args_os().skip(1))
}

fn first_openable<I, P>(args: I) -> Option<PathBuf>
where
    I: IntoIterator<Item = P>,
    P: Into<PathBuf>,
{
    args.into_iter()
        .map(Into::into)
        .map(normalize_argument)
        .find(|candidate| is_openable_file(candidate))
}

/// `file:///…` → local path. Anything else is returned untouched.
fn normalize_argument(argument: PathBuf) -> PathBuf {
    let text = argument.to_string_lossy();
    let Some(rest) = text.strip_prefix("file://") else {
        return argument;
    };
    // `file:///path` and `file://localhost/path` are local; a real host means a
    // remote share this app cannot open — leave it for `is_file` to reject.
    let rest = rest.strip_prefix("localhost").unwrap_or(rest);
    if !rest.starts_with('/') {
        return argument;
    }
    let decoded = percent_decode(rest);
    #[cfg(windows)]
    let decoded = match decoded.strip_prefix('/') {
        // `file:///C:/dir/a.xmind` → `C:/dir/a.xmind`
        Some(stripped) if stripped.as_bytes().get(1) == Some(&b':') => stripped.to_string(),
        _ => decoded,
    };
    PathBuf::from(decoded)
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            if let (Some(high), Some(low)) = (hex_digit(bytes[index + 1]), hex_digit(bytes[index + 2])) {
                out.push(high * 16 + low);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_digit(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

pub(crate) fn is_openable_file(path: &Path) -> bool {
    path.is_file() && has_openable_extension(path)
}

fn has_openable_extension(path: &Path) -> bool {
    path.extension()
        .and_then(OsStr::to_str)
        .is_some_and(|ext| {
            OPENABLE_EXTENSIONS
                .iter()
                .any(|known| ext.eq_ignore_ascii_case(known))
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn recognises_openable_extensions_case_insensitively() {
        assert!(has_openable_extension(Path::new(r"C:\My Maps\test.xmind")));
        assert!(has_openable_extension(Path::new("notes.XMIND")));
        assert!(has_openable_extension(Path::new("outline.OpML")));
        assert!(!has_openable_extension(Path::new("app.exe")));
        assert!(!has_openable_extension(Path::new("README")));
    }

    #[test]
    fn skips_flags_and_finds_the_real_file() {
        let path = env::temp_dir().join(format!("xmind-rs-cli-{}.xmind", std::process::id()));
        fs::write(&path, b"not a real map").unwrap();
        let chosen = first_openable(["--some-flag", path.to_str().unwrap()]);
        fs::remove_file(&path).unwrap();
        assert_eq!(chosen, Some(path));
    }

    /// Desktop entries on Linux pass `%U`; the file must still open.
    #[test]
    fn accepts_file_urls_from_desktop_entries() {
        let dir = env::temp_dir().join(format!("xmind-rs url {}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("my map.xmind");
        fs::write(&path, b"not a real map").unwrap();
        // `file:///C:/…` on Windows, `file:///tmp/…` elsewhere.
        let mut text = path.to_string_lossy().replace('\\', "/");
        if !text.starts_with('/') {
            text.insert(0, '/');
        }
        let url = format!("file://{}", text.replace(' ', "%20"));
        let chosen = first_openable([url.as_str()]);
        fs::remove_file(&path).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(chosen, Some(path));
    }

    #[test]
    fn rejects_file_urls_with_a_remote_host() {
        assert_eq!(
            normalize_argument(PathBuf::from("file://server/share/a.xmind")),
            PathBuf::from("file://server/share/a.xmind")
        );
    }

    #[test]
    fn decodes_percent_escapes() {
        assert_eq!(percent_decode("a%20b%2Fx"), "a b/x");
        // A stray '%' is kept literally instead of being dropped.
        assert_eq!(percent_decode("100%.xmind"), "100%.xmind");
        assert_eq!(percent_decode("%E4%B8%AD"), "中");
    }

    #[cfg(windows)]
    #[test]
    fn strips_the_leading_slash_before_a_windows_drive() {
        assert_eq!(
            normalize_argument(PathBuf::from("file:///C:/maps/a.xmind")),
            PathBuf::from("C:/maps/a.xmind")
        );
    }

    #[test]
    fn ignores_missing_or_unsupported_files() {
        let missing = env::temp_dir().join(format!("xmind-rs-missing-{}.xmind", std::process::id()));
        assert_eq!(first_openable([missing.to_str().unwrap()]), None);

        let exe = env::current_exe().unwrap();
        assert_eq!(first_openable([exe.to_str().unwrap()]), None);
    }
}
