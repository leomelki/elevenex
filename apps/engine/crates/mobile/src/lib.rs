//! Native access-only Connect controller. See docs/phone-connect.md.
mod controller;
mod events;
mod protocol;
#[cfg(all(test, not(any(target_os = "android", target_os = "ios"))))]
mod tests;
mod watch;
mod workspace;

use connect::{Relay, Viewer};
use controller::Controller;
use events::Events;
use parking_lot::Mutex;
use protocol::{COMMAND_LIMIT, Command, VAULT_LIMIT};
use std::{
    collections::HashMap,
    ffi::{CString, c_char},
    panic::catch_unwind,
    path::PathBuf,
    ptr,
    sync::{Arc, LazyLock},
    thread::{self, JoinHandle},
    time::Duration,
};
use tokio::{runtime::Builder, sync::mpsc};

struct Handle {
    events: Arc<Events>,
    send: mpsc::Sender<Command>,
    worker: JoinHandle<()>,
}

#[derive(Default)]
struct Registry {
    last: u64,
    handles: HashMap<u64, Handle>,
}

static HANDLES: LazyLock<Mutex<Registry>> = LazyLock::new(Mutex::default);

fn start(profile: PathBuf, restored: Option<Viewer>, relay: Relay) -> Option<u64> {
    if !profile.is_absolute()
        || profile.parent().is_none()
        || !profile.symlink_metadata().ok()?.is_dir()
    {
        return None;
    }
    let runtime =
        Builder::new_current_thread().enable_all().max_blocking_threads(8).build().ok()?;
    let (send, commands) = mpsc::channel(32);
    let events = Arc::<Events>::default();
    let controller = Controller {
        relay: Arc::new(relay),
        profile,
        events: events.clone(),
        commands,
        store_id: 0,
        retiring: Default::default(),
    };
    let mut registry = HANDLES.lock();
    let id = registry.last.checked_add(1)?;
    let failure = events.clone();
    let worker = thread::Builder::new()
        .name("Connect".into())
        .stack_size(4 << 20)
        .spawn(move || {
            if catch_unwind(std::panic::AssertUnwindSafe(|| {
                runtime.block_on(controller.run(restored))
            }))
            .is_err()
            {
                failure.forget_account();
                failure.emit(protocol::Event::signed_out(Some("Connect stopped.")));
            }
            runtime.shutdown_timeout(Duration::from_secs(1));
        })
        .ok()?;
    registry.last = id;
    registry.handles.insert(id, Handle { events, send, worker });
    Some(id)
}

// SAFETY: the caller supplies a readable C string for this call. Scan only
// through its terminator or the limit, whichever comes first.
unsafe fn input(raw: *const c_char, limit: usize) -> Option<String> {
    if raw.is_null() {
        return None;
    }
    for len in 0..=limit {
        if unsafe { *raw.add(len) } == 0 {
            let bytes = unsafe { std::slice::from_raw_parts(raw.cast::<u8>(), len) };
            return std::str::from_utf8(bytes).ok().map(str::to_owned);
        }
    }
    None
}

/// # Safety
/// Supply a valid NUL-terminated UTF-8 private directory and optionally
/// another such string from this app's secure vault. Both are borrowed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ex_mobile_create(
    profile_dir: *const c_char,
    saved_json: *const c_char,
) -> u64 {
    catch_unwind(|| {
        let profile = unsafe { input(profile_dir, 4096) }?;
        let restored = if saved_json.is_null() {
            None
        } else {
            let value = unsafe { input(saved_json, VAULT_LIMIT) }?;
            Some(Viewer::restore(value.as_bytes()).ok()?)
        };
        start(profile.into(), restored, Relay::new().ok()?)
    })
    .ok()
    .flatten()
    .unwrap_or(0)
}

/// # Safety
/// command_json must remain a valid C string for this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ex_mobile_send(handle: u64, command_json: *const c_char) -> i32 {
    catch_unwind(|| {
        let text = unsafe { input(command_json, COMMAND_LIMIT) }?;
        let Some(command) = Command::parse(text.as_bytes()) else {
            // Validate and advance only this live handle's pending operation.
            // Never queue a speculative read behind another read or a reconnect.
            let command = serde_json::from_str::<phone_host::ExportCommand>(&text).ok()?;
            let events = HANDLES.lock().handles.get(&handle)?.events.clone();
            return (!events.stop.is_cancelled() && events.export(command)).then_some(());
        };
        let registry = HANDLES.lock();
        let h = registry.handles.get(&handle)?;
        if h.events.stop.is_cancelled()
            || matches!(command, Command::Stored { id, .. } if !h.events.delivered(id))
            || (h.events.busy()
                && !matches!(
                    command,
                    Command::SignOut {} | Command::Stored { .. } | Command::Disconnect {}
                ))
        {
            return None;
        }
        h.events.enqueue(&h.send, command)
    })
    .ok()
    .flatten()
    .is_some() as i32
}

/// One native consumer per handle. The returned string outlives the handle.
#[unsafe(no_mangle)]
pub extern "C" fn ex_mobile_next(handle: u64, timeout_ms: u32) -> *mut c_char {
    catch_unwind(|| {
        let events = HANDLES.lock().handles.get(&handle)?.events.clone();
        let event = events.next(Duration::from_millis(timeout_ms.into()))?;
        let bytes = serde_json::to_vec(&event).ok()?;
        Some(CString::new(bytes).ok()?.into_raw())
    })
    .ok()
    .flatten()
    .unwrap_or(ptr::null_mut())
}

/// # Safety
/// Pass null or an unmodified, still-owned result of ex_mobile_next once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ex_mobile_free(event: *mut c_char) {
    if !event.is_null() {
        let _ = catch_unwind(|| drop(unsafe { CString::from_raw(event) }));
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn ex_mobile_close(handle: u64) {
    let _ = catch_unwind(|| {
        let old = HANDLES.lock().handles.remove(&handle);
        if let Some(h) = old {
            h.events.close();
            drop(h.send);
            let _ = h.worker.join();
        }
    });
}
