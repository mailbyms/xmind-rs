// A release binary built without `custom-protocol` points the WebView at the
// Vite dev server, which is not running for a double-clicked exe. Fail loudly
// at compile time rather than shipping a blank window.
#[cfg(all(not(debug_assertions), dev))]
compile_error!(
    "release builds must enable the `custom-protocol` feature; run `npm run build:app` \
     (or `cargo build --release --features custom-protocol`)"
);

mod cli;
mod commands;
mod file_lock;
mod focus;
mod paths;
mod state;

use state::{startup_log, AppState};
use std::path::Path;
use tauri::Manager;

/// Outcome of claiming a document for this process.
enum Claim {
    /// This process may open the file (the lock is already held on success).
    Ours,
    /// Another window owns it and has been raised; this launch has no purpose.
    Duplicate,
}

/// Take the exclusive-open lock for `path`, or ask the instance that already
/// owns it to come forward.
///
/// Failing to reach the owner is *not* a duplicate: the caller continues and
/// `doc_open` reports the conflict, so the user still gets a window and a
/// readable reason instead of a silent no-op.
fn claim_document(state: &AppState, path: &Path) -> Claim {
    match state.try_open_lock(path) {
        Ok(Some(lock)) => {
            state.install_open_lock(lock);
            Claim::Ours
        }
        // This instance already holds that document.
        Ok(None) => Claim::Ours,
        Err(error) => {
            if crate::focus::raise_owner(&state.layout.locks, path) {
                Claim::Duplicate
            } else {
                startup_log(&format!("cannot claim {}: {error}", path.display()));
                Claim::Ours
            }
        }
    }
}

/// Claim the command-line file before the UI exists.
///
/// * The lock is taken on success, so the still-starting process cannot lose
///   the document to a third instance in the meantime (`doc_open` later
///   recognises its own lock and just reuses it).
/// * If another instance owns the file, that instance is raised and this
///   process exits without ever building a window (Windows / Linux argv).
///
/// `true` means "this launch was a duplicate — do not start the app".
fn hand_over_startup_file(state: &AppState) -> bool {
    let Some(path) = state.startup_file.lock().unwrap().clone() else {
        return false;
    };
    if matches!(claim_document(state, &path), Claim::Duplicate) {
        startup_log(&format!(
            "another window owns {}; raised it, exiting this launch",
            path.display()
        ));
        return true;
    }
    false
}

pub fn run() {
    let state = AppState::init().unwrap_or_else(|error| {
        eprintln!("[xmind-rs] 数据目录初始化失败: {error}");
        std::process::exit(1);
    });
    startup_log(&format!(
        "app data dir: {} ({} override={})",
        state.layout.root.display(),
        paths::DATA_DIR_ENV,
        std::env::var_os(paths::DATA_DIR_ENV).is_some()
    ));
    startup_log(&format!(
        "startup mode: {} | webview: OS-provided | eager work: settings.json only",
        if cfg!(dev) { "DEV / external Vite server" } else { "PRODUCTION / embedded frontend" }
    ));
    if let Some(path) = state.startup_file.lock().unwrap().as_ref() {
        startup_log(&format!("startup file from command line: {}", path.display()));
    }

    // Explorer "Open with" on a file that is already open: hand the request to
    // the window that owns it and leave *before* a window is ever created. The
    // launch must be invisible — no empty shell, no blink of "正在准备画布".
    if hand_over_startup_file(&state) {
        return;
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::app_set_read_only,
            commands::app_set_theme,
            commands::app_set_active_sheet,
            commands::app_clear_recent,
            commands::app_log,
            commands::app_quit,
            commands::doc_new,
            commands::doc_restore,
            commands::doc_save_recovery,
            commands::doc_open,
            commands::doc_save,
            commands::doc_export,
            commands::doc_branch_svg,
            commands::doc_export_branch,
            commands::doc_write_bytes,
            commands::doc_layout,
            commands::doc_add_child,
            commands::doc_add_sibling,
            commands::doc_add_sibling_before,
            commands::doc_insert_parent,
            commands::doc_add_floating,
            commands::doc_duplicate,
            commands::doc_delete,
            commands::doc_delete_single,
            commands::doc_indent,
            commands::doc_outdent,
            commands::doc_fold_all,
            commands::doc_focus_branch,
            commands::doc_reset_position,
            commands::doc_add_sheet_from_topic,
            commands::doc_rename,
            commands::doc_edit_begin,
            commands::doc_edit_text,
            commands::doc_edit_end,
            commands::doc_set_note,
            commands::doc_set_labels,
            commands::doc_toggle_marker,
            commands::doc_set_markers,
            commands::doc_set_style,
            commands::doc_set_style_many,
            commands::doc_clear_style,
            commands::doc_clear_style_many,
            commands::doc_set_width,
            commands::doc_set_canvas,
            commands::doc_set_side,
            commands::doc_set_image,
            commands::doc_toggle_fold,
            commands::doc_set_fold,
            commands::doc_move,
            commands::doc_move_free,
            commands::doc_add_decor,
            commands::doc_remove_decor,
            commands::doc_rename_decor,
            commands::doc_set_decor_range,
            commands::doc_set_summary_style,
            commands::doc_set_href,
            commands::doc_set_structure,
            commands::doc_apply_skeleton,
            commands::doc_add_sheet,
            commands::doc_remove_sheet,
            commands::doc_rename_sheet,
            commands::doc_undo,
            commands::doc_redo,
            commands::resource_put,
            commands::resource_data,
            commands::ai_status,
            commands::ai_get_config,
            commands::ai_set_config,
            commands::ai_clear_config,
            commands::ai_expand,
            commands::ai_chat,
        ])
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                startup_log(&format!("window created: {}", window.label()));
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build xmind-rs")
        .run(on_run_event);
}

/// macOS Finder "Open with" delivers the file as an Apple Event, which Tauri
/// surfaces as `RunEvent::Opened` — NOT as argv (that is the Windows path,
/// already handled in `cli.rs`). Handle both the cold-start case (webview not
/// ready yet) and the already-running case (webview listening for "opened").
#[cfg(target_os = "macos")]
fn on_run_event(app: &tauri::AppHandle, event: tauri::RunEvent) {
    use tauri::Emitter;

    if let tauri::RunEvent::Opened { urls } = event {
        for url in urls {
            // file:// URL -> filesystem path.
            let Ok(path) = url.to_file_path() else {
                startup_log(&format!("ignored non-file open URL: {url}"));
                continue;
            };
            if !cli::is_openable_file(&path) {
                startup_log(&format!("ignored unsupported open file: {}", path.display()));
                continue;
            }
            startup_log(&format!("opened file via Finder: {}", path.display()));
            let path_string = path.to_string_lossy().to_string();
            if let Some(state) = app.try_state::<AppState>() {
                // A second process (`open -n`, a direct binary launch, or a
                // script) may receive the same file. Its window already exists
                // by now, so it cannot vanish before first paint like the argv
                // path — hide it and leave at once instead of opening a
                // duplicate copy of a document that another window owns.
                if matches!(claim_document(&state, &path), Claim::Duplicate) {
                    startup_log(&format!(
                        "another window owns {}; raised it, closing this launch",
                        path.display()
                    ));
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.hide();
                    }
                    app.exit(0);
                    return;
                }
                // Cold start: the frontend reads startup_file through
                // app_info once the webview is ready.
                *state.startup_file.lock().unwrap() = Some(path);
            }
            // Already running: the frontend listens for this event.
            // Harmless when no webview is listening yet.
            let _ = app.emit("opened", path_string);
        }
    }
}

/// Windows and Linux deliver "open with" through argv, so there is no run-loop
/// event to react to; the signature keeps the `.run()` call site identical.
#[cfg(not(target_os = "macos"))]
fn on_run_event(_app: &tauri::AppHandle, _event: tauri::RunEvent) {}
