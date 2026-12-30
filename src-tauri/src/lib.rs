#[cfg(debug_assertions)]
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{Emitter, Manager};

mod editor;
mod editor_playback;

mod recording;
mod recording_file;
mod regular_mp4;
mod screen;
mod latest_frame;
#[cfg(target_os = "macos")]
mod jpeg_macos;
#[cfg(target_os = "macos")]
mod screen_frame_status;
mod screen_preview;
mod screen_stream;
mod system_audio;
mod system_audio_stream;

use recording_file::RecordingFile;
use screen_stream::ScreenStreamState;
use system_audio_stream::SystemAudioStreamState;

/// Path for a new recording, named after the current time.
fn recording_path(extension: &str) -> Result<PathBuf, String> {
    let timestamp = chrono::Local::now().format("%Y%m%d_%H%M%S_%f");
    Ok(recordings_dir()?.join(format!("recording_{}.{}", timestamp, extension)))
}

fn recordings_dir() -> Result<PathBuf, String> {
    // In debug/dev mode, save to test-results directory
    #[cfg(debug_assertions)]
    {
        let manifest_dir = env!("CARGO_MANIFEST_DIR");
        let test_results_dir = PathBuf::from(manifest_dir).join("../test-results");

        std::fs::create_dir_all(&test_results_dir)
            .map_err(|e| format!("Failed to create test-results directory: {}", e))?;

        Ok(test_results_dir)
    }

    // In release mode, save to user's videos directory
    #[cfg(not(debug_assertions))]
    {
        dirs::video_dir().ok_or_else(|| "Could not find videos directory".to_string())
    }
}

/// Debug builds keep the frontend's timing report next to the recording.
#[cfg(debug_assertions)]
fn write_timing(request: &tauri::ipc::Request<'_>, output_path: &Path) {
    if let Some(timing) = request
        .headers()
        .get("x-recording-timing")
        .and_then(|v| v.to_str().ok())
    {
        let _ = std::fs::write(output_path.with_extension("timing.json"), timing);
    }
}

/// Start the file that the MP4 is written to while it is being recorded.
#[tauri::command(async)]
fn open_recording_file(file: tauri::State<'_, RecordingFile>) -> Result<(), String> {
    file.open(recording_path("mp4.partial")?)
        .map_err(|e| format!("Failed to create video file: {}", e))
}

/// Write one piece of the MP4 (raw body) at the offset in `x-position`.
#[tauri::command(async)]
fn write_recording_file(
    request: tauri::ipc::Request<'_>,
    file: tauri::State<'_, RecordingFile>,
) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("write_recording_file expects a raw byte body".to_string());
    };
    let position = request
        .headers()
        .get("x-position")
        .and_then(|v| v.to_str().ok()?.parse().ok())
        .ok_or("write_recording_file expects an x-position header")?;
    file.write(position, bytes)
        .map_err(|e| format!("Failed to write video file: {}", e))
}

/// Give the finished MP4 its final name and return the path.
#[tauri::command(async)]
fn finish_recording_file(
    #[cfg_attr(not(debug_assertions), allow(unused_variables))] request: tauri::ipc::Request<'_>,
    file: tauri::State<'_, RecordingFile>,
) -> Result<String, String> {
    let output_path = recording_path("mp4")?;
    file.finish(&output_path)
        .map_err(|e| format!("Failed to save video file: {}", e))?;
    #[cfg(debug_assertions)]
    write_timing(&request, &output_path);
    Ok(output_path.to_string_lossy().to_string())
}

/// Delete the file of a take that cannot be finished.
#[tauri::command(async)]
fn discard_recording_file(file: tauri::State<'_, RecordingFile>) {
    file.discard();
}

/// Finish the takes that were cut off when the app or its page ended, and return their paths.
#[tauri::command(async)]
fn recover_recordings(file: tauri::State<'_, RecordingFile>) -> Result<Vec<PathBuf>, String> {
    file.recover(&recordings_dir()?)
        .map_err(|e| format!("Failed to look for interrupted recordings: {}", e))
}

/// Tauri command: Save media recording from frontend (WebM or MP4)
/// Frontend handles encoding and muxing, backend just saves the file
#[tauri::command(async)]
fn save_media_recording(request: tauri::ipc::Request<'_>) -> Result<String, String> {
    // Video bytes arrive as the raw IPC request body (not base64), so large
    // recordings don't hit the JS string-length limit on the way to Rust.
    let tauri::ipc::InvokeBody::Raw(video_bytes) = request.body() else {
        return Err("save_media_recording expects a raw byte body".to_string());
    };

    // Determine the extension from the container's magic bytes (more reliable
    // than a passed mime type): WebM/Matroska starts with the EBML header, MP4
    // has "ftyp" at byte offset 4.
    let extension = if video_bytes.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        "webm"
    } else if video_bytes.get(4..8) == Some(&b"ftyp"[..]) {
        "mp4"
    } else {
        "webm" // Default to webm
    };

    let output_path = recording_path(extension)?;

    use std::io::Write;
    let temporary = output_path.with_extension(format!("{}.partial", extension));
    let result = (|| -> std::io::Result<()> {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        file.write_all(video_bytes)?;
        file.sync_all()?;
        std::fs::rename(&temporary, &output_path)?;
        Ok(())
    })();
    if let Err(e) = result {
        let _ = std::fs::remove_file(&temporary);
        return Err(format!("Failed to save video file: {}", e));
    }

    #[cfg(debug_assertions)]
    write_timing(&request, &output_path);
    let path_str = output_path.to_string_lossy().to_string();
    println!(
        "[Backend-MediaRecorder] Saved {}: {} ({} bytes)",
        extension.to_uppercase(),
        path_str,
        video_bytes.len()
    );

    Ok(path_str)
}

/// Quit from the Dock, from another app and at log-out does not go through the menu: AppKit asks the
/// app delegate, and tao's has no answer, which counts as yes. During a take or with unfinished work in
/// the editor, say no and let the page tell the user why, as for Cmd-Q. Otherwise these still end the
/// app at once, so that it never holds up a log-out for nothing.
#[cfg(target_os = "macos")]
fn guard_quit(app: &tauri::AppHandle) {
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, Imp, Sel};
    use objc2::{class, ffi, msg_send, sel};
    static APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();
    /// Returns an `NSApplicationTerminateReply`.
    extern "C-unwind" fn should_terminate(_: *mut AnyObject, _: Sel, _: *mut AnyObject) -> usize {
        let Some(app) = APP.get() else {
            return 1; // NSTerminateNow
        };
        if !app.state::<RecordingFile>().is_recording() {
            if !app.state::<editor::Editor>().ask_before_quit(is_log_out()) {
                return 1;
            }
            // The app is often not in front here. A take is left alone: it may show this screen.
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
            }
            unsafe {
                let ns_app: Retained<AnyObject> =
                    msg_send![class!(NSApplication), sharedApplication];
                let _: () = msg_send![&ns_app, activateIgnoringOtherApps: true];
            }
        }
        let _ = app.emit("editor-close-requested", ());
        0 // NSTerminateCancel
    }
    let _ = APP.set(app.clone());
    unsafe {
        let ns_app: Retained<AnyObject> = msg_send![class!(NSApplication), sharedApplication];
        let delegate: Option<Retained<AnyObject>> = msg_send![&ns_app, delegate];
        if let Some(delegate) = delegate {
            let method: extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> usize =
                should_terminate;
            ffi::class_addMethod(
                std::ptr::from_ref(delegate.class()).cast_mut(),
                sel!(applicationShouldTerminate:),
                std::mem::transmute::<_, Imp>(method),
                c"Q@:@".as_ptr(),
            );
        }
    }
}

/// Whether the quit request being handled comes from a log-out, restart or shutdown.
#[cfg(target_os = "macos")]
fn is_log_out() -> bool {
    use objc2::{class, msg_send, rc::Retained, runtime::AnyObject};
    let reason = || -> Option<u32> {
        unsafe {
            let manager: Retained<AnyObject> =
                msg_send![class!(NSAppleEventManager), sharedAppleEventManager];
            let event: Option<Retained<AnyObject>> = msg_send![&manager, currentAppleEvent];
            let keyword = u32::from_be_bytes(*b"why?"); // kAEQuitReason
            let why: Option<Retained<AnyObject>> =
                msg_send![&event?, attributeDescriptorForKeyword: keyword];
            Some(msg_send![&why?, typeCodeValue])
        }
    };
    // kAEReallyLogOut, kAERestart, kAEShutDown
    reason().is_some_and(|why| matches!(&why.to_be_bytes(), b"rlgo" | b"rest" | b"shut"))
}

/// Keep the page at full speed while its window is covered, minimised or on another Space.
/// Otherwise App Nap slows it after about 30 s, and a recording drops from 30 to 10 fps and
/// loses sound. Only this private WebKit setting prevents it; without it nothing else changes.
#[cfg(target_os = "macos")]
fn keep_running_when_hidden(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    use objc2::{msg_send, rc::Retained, runtime::AnyObject, sel};
    window.with_webview(|webview| unsafe {
        let webview = &*webview.inner().cast::<AnyObject>();
        let configuration: Retained<AnyObject> = msg_send![webview, configuration];
        let preferences: Retained<AnyObject> = msg_send![&configuration, preferences];
        let setter = sel!(_setPageVisibilityBasedProcessSuppressionEnabled:);
        if msg_send![&preferences, respondsToSelector: setter] {
            let _: () = msg_send![&preferences, _setPageVisibilityBasedProcessSuppressionEnabled: false];
        }
    })
}

/// AppKit saves the window's size and position whenever they change. Open the window as it was last.
/// AppKit alone would open it on the screen in use and shrink it to fit there, so that is left for
/// when its title bar would be on no screen.
#[cfg(target_os = "macos")]
fn remember_window_frame(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSScreen, NSWindow};
    use objc2_foundation::{NSPoint, NSPointInRect, NSRectFromString, NSUserDefaults, ns_string};
    let main_thread = MainThreadMarker::new().expect("setup runs on the main thread");
    let ns_window = unsafe { &*window.ns_window()?.cast::<NSWindow>() };
    let saved = NSUserDefaults::standardUserDefaults()
        .stringForKey(ns_string!("NSWindow Frame main"))
        .map(|frame| NSRectFromString(&frame));
    ns_window.setFrameAutosaveName(ns_string!("main"));
    if let Some(frame) = saved {
        let title_bar = NSPoint::new(
            frame.origin.x + frame.size.width / 2.0,
            frame.origin.y + frame.size.height - 1.0,
        );
        if NSScreen::screens(main_thread)
            .iter()
            .any(|screen| NSPointInRect(title_bar, screen.frame()))
        {
            ns_window.setFrame_display(frame, false);
        }
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let screen_stream_state = Arc::new(ScreenStreamState::default());
    let system_audio_stream_state = Arc::new(SystemAudioStreamState::default());

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let editor = editor::Editor::start(app.path().app_data_dir()?.join("editor"))
                .map_err(std::io::Error::other)?;
            app.manage(editor);
            #[cfg(target_os = "macos")]
            {
                if let Some(window) = app.get_webview_window("main") {
                    keep_running_when_hidden(&window)?;
                    remember_window_frame(&window)?;
                }
                guard_quit(app.handle());
                // AppKit's predefined Quit calls terminate: directly, bypassing
                // Tauri ExitRequested. Route Cmd-Q through the document guard.
                use tauri::menu::{Menu, MenuItem, MenuItemKind};
                let menu = Menu::default(app.handle())?;
                if let Some(MenuItemKind::Submenu(app_menu)) = menu.items()?.first() {
                    let count = app_menu.items()?.len();
                    app_menu.remove_at(count - 1)?;
                    app_menu.append(&MenuItem::with_id(
                        app,
                        "editor-quit",
                        "Quit ASMR Recorder",
                        true,
                        Some("CmdOrCtrl+Q"),
                    )?)?;
                }
                app.set_menu(menu)?;
                app.on_menu_event(|app, event| {
                    if event.id().as_ref() == "editor-quit" {
                        let _ = app.emit("editor-close-requested", ());
                    }
                });
            }
            #[cfg(desktop)]
            app.handle()
                .plugin(tauri_plugin_updater::Builder::new().build())?;
            Ok(())
        })
        .manage(screen_stream_state)
        .manage(system_audio_stream_state)
        .manage(RecordingFile::default())
        .invoke_handler(tauri::generate_handler![
            editor::editor_snapshot,
            editor::editor_execute,
            editor::editor_effects,
            editor::editor_import_take,
            editor::editor_frame,
            editor::editor_waveform,
            editor::editor_transport,
            editor::editor_close_answered,
            editor::editor_shutdown,
            editor::editor_query,
            editor::editor_commands,
            screen::list_displays,
            screen_preview::capture_display_preview,
            screen_preview::open_screen_recording_settings,
            screen_preview::open_microphone_settings,
            recording::get_available_devices,
            recording::list_audio_apps,
            save_media_recording,
            open_recording_file,
            write_recording_file,
            finish_recording_file,
            discard_recording_file,
            recover_recordings,
            screen_stream::start_screen_stream,
            screen_stream::stop_screen_stream,
            screen_stream::ack_screen_frame,
            system_audio_stream::start_system_audio_stream,
            system_audio_stream::stop_system_audio_stream,
            system_audio_stream::ack_system_audio_chunk,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                if (code.is_none() || code == Some(0))
                    && !app
                        .state::<editor::Editor>()
                        .closing
                        .load(std::sync::atomic::Ordering::SeqCst)
                {
                    api.prevent_exit();
                    let _ = app.emit("editor-close-requested", ());
                }
            }
        });
}
