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
mod mac_keys;
mod paths;
mod state;

use state::{startup_log, AppState};
use std::path::Path;
use std::sync::atomic::Ordering;
use tauri::{Emitter, Manager};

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

    let builder = tauri::Builder::default()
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
            commands::app_confirm_close,
            mac_keys::mac_keys_editing,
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
            // macOS：菜单的 key equivalent 会先于 WebView 吃掉 ⌘ 组合键，
            // 装本地事件监视器把应用自己的快捷键转给前端（见 mac_keys.rs）。
            #[cfg(target_os = "macos")]
            mac_keys::install(app.handle());
            Ok(())
        })
        // 退出前确认：窗口关闭（标题栏关闭按钮、Alt+F4、任务栏、macOS 红点）
        // 时文档有未保存改动就拦下来，交给前端弹「保存 / 不保存 / 取消」。
        // 没改动或用户已确认时直接放行。
        .on_window_event(|window, event| {
            let tauri::WindowEvent::CloseRequested { api, .. } = event else {
                return;
            };
            let state = window.state::<AppState>();
            if state.close_confirmed.load(Ordering::Relaxed)
                || !state.dirty.load(Ordering::Relaxed)
            {
                return;
            }
            api.prevent_close();
            if window.emit("close-requested", ()).is_err() {
                // No renderer to ask: never trap the window.
                state.close_confirmed.store(true, Ordering::Relaxed);
                let _ = window.destroy();
            }
        });

    // macOS 默认菜单的「退出」直接调用 NSApp terminate，绕过了窗口的
    // CloseRequested 和 RunEvent::ExitRequested；换成自己接管的菜单，让
    // Cmd+Q 也先走未保存检查。
    #[cfg(target_os = "macos")]
    let builder = builder
        .menu(build_macos_menu)
        .on_menu_event(|app, event| {
            if event.id() == "quit" {
                request_user_exit(app);
            }
        });

    builder
        .build(tauri::generate_context!())
        .expect("failed to build xmind-rs")
        .run(on_run_event);
}

/// macOS 应用菜单：复制 Tauri 默认菜单，只把预定义 Quit 换成自定义项 `quit`。
#[cfg(target_os = "macos")]
fn build_macos_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu};

    let pkg_info = app.package_info();
    let config = app.config();
    let about_metadata = AboutMetadata {
        name: Some(pkg_info.name.clone()),
        version: Some(pkg_info.version.to_string()),
        copyright: config.bundle.copyright.clone(),
        authors: config.bundle.publisher.clone().map(|p| vec![p]),
        ..Default::default()
    };
    let quit = MenuItem::with_id(
        app,
        "quit",
        format!("退出 {}", pkg_info.name),
        true,
        Some("CmdOrCtrl+Q"),
    )?;

    let app_menu = Submenu::with_items(
        app,
        pkg_info.name.clone(),
        true,
        &[
            &PredefinedMenuItem::about(app, None, Some(about_metadata))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;
    let edit_menu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let view_menu = Submenu::with_items(
        app,
        "View",
        true,
        &[&PredefinedMenuItem::fullscreen(app, None)?],
    )?;
    let window_menu = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;
    let help_menu = Submenu::with_items(app, "Help", true, &[])?;

    Menu::with_items(
        app,
        &[&app_menu, &edit_menu, &view_menu, &window_menu, &help_menu],
    )
}

/// 菜单「退出」/ macOS 监视器里的 ⌘Q：有未保存改动时弹确认，否则直接退出。
#[cfg(target_os = "macos")]
pub(crate) fn request_user_exit(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<AppState>() else {
        app.exit(0);
        return;
    };
    if state.close_confirmed.load(Ordering::Relaxed) || !state.dirty.load(Ordering::Relaxed) {
        app.exit(0);
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        let _ = window.emit("close-requested", ());
    }
}

/// Run-loop events:
///
/// * macOS Finder "Open with" delivers the file as an Apple Event, which Tauri
///   surfaces as `RunEvent::Opened` — NOT as argv (that is the Windows/Linux
///   path, already handled in `cli.rs`). Handle both the cold-start case
///   (webview not ready yet) and the already-running case (webview listening
///   for "opened").
/// * `RunEvent::ExitRequested` (Cmd+Q / dock "Quit" on macOS) bypasses the
///   window's `CloseRequested`, so the unsaved-changes guard lives here too.
fn on_run_event(app: &tauri::AppHandle, event: tauri::RunEvent) {
    match event {
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Opened { urls } => {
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
                        state.close_confirmed.store(true, Ordering::Relaxed);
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
        // `code: None` means the exit came from the user/OS (Cmd+Q), not from
        // our own `app.exit(0)` (duplicate launch). Only the former needs the
        // unsaved-changes prompt; the latter is already confirmed.
        tauri::RunEvent::ExitRequested { code: None, api, .. } => {
            let Some(state) = app.try_state::<AppState>() else {
                return;
            };
            if state.close_confirmed.load(Ordering::Relaxed)
                || !state.dirty.load(Ordering::Relaxed)
            {
                return;
            }
            api.prevent_exit();
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
                let _ = window.emit("close-requested", ());
            }
        }
        _ => {}
    }
}
