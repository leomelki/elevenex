//! One native Files handoff per workspace. The event queue never owns the bytes.
//! Materialize a chunk only when the serial native reader actually takes it.
use super::*;
use base64::{Engine, prelude::BASE64_STANDARD};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::OnceLock, time::SystemTime};
use tokio::time::Instant;

mod sources;
pub use sources::{DownloadSelection, VerifiedDownload};
pub(super) use sources::{request, site};

const CHUNK: usize = 192 * 1024;
const LIFETIME: Duration = Duration::from_secs(180);

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ExportCommand {
    ExportClaim { claim_id: String },
    ExportRead { claim_id: String, offset: usize },
    ExportFinish { claim_id: String, outcome: Outcome },
    ExportCancel { claim_id: String },
}
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    Saved,
    Failed,
    Unknown,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum Source {
    Artefact { task_id: u64, artefact_id: String, revision: u64 },
    Download { task_id: u64, origin: Option<String> },
}

#[derive(Serialize)]
#[serde(tag = "event", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum ExportEvent {
    Offer {
        claim_id: String,
        machine_id: String,
        port: u16,
        scope_id: String,
        source: Source,
        label: String,
        basename: String,
        mime: &'static str,
        total: usize,
    },
    Claimed {
        claim_id: String,
        total: usize,
    },
    Chunk {
        claim_id: String,
        offset: usize,
        total: usize,
        base64: String,
    },
    Ended {
        claim_id: String,
        status: &'static str,
    },
}

struct Client {
    alive: Box<dyn Fn() -> bool + Send + Sync>,
    wake: Box<dyn Fn() + Send + Sync>,
}

pub struct NativeExports {
    machine_id: String,
    port: u16,
    stop: CancellationToken,
    client: OnceLock<Client>,
    slot: Mutex<Slot>,
}

impl PhoneHost {
    /// Opt in before delivering the launch. Callbacks must not retain this host.
    pub fn enable_exports(
        &self,
        alive: impl Fn() -> bool + Send + Sync + 'static,
        wake: impl Fn() + Send + Sync + 'static,
    ) -> Option<Arc<NativeExports>> {
        let exports = &self.state.exports;
        exports.client.set(Client { alive: Box::new(alive), wake: Box::new(wake) }).ok()?;
        Some(exports.clone())
    }
}

#[derive(Default)]
struct Slot {
    scope: String,
    // Keep only small, scope-local receipts. Refuse further starts at the bound
    // instead of forgetting an operation and accepting a replay.
    receipts: HashMap<String, &'static str>,
    pending: Option<Pending>,
    ended: Option<ExportEvent>,
}
struct Pending {
    request: String,
    claim: String,
    end: CancellationToken,
    viewer: CancellationToken,
    done: CancellationToken,
    until: Instant,
    wall: SystemTime,
    phase: Phase,
    offset: usize,
    bytes: Box<[u8]>,
}
enum Phase {
    Preparing,
    Offer(Box<ExportEvent>),
    Offered,
    Claiming,
    Reading,
    Chunk,
}

impl Slot {
    fn finish(&mut self, status: &'static str) {
        let Some(p) = self.pending.take() else { return };
        p.done.cancel();
        // Once any bytes have left Rust a timeout or external cancellation
        // cannot establish whether the provider has already written a file.
        let status = if p.offset != 0 && matches!(status, "expired" | "cancelled") {
            "unknown"
        } else {
            status
        };
        if !matches!(p.phase, Phase::Preparing | Phase::Offer(_)) {
            self.ended = Some(ExportEvent::Ended { claim_id: p.claim, status });
        }
        self.receipts.insert(p.request, status);
    }

    fn expire(&mut self) {
        if let Some(p) = &self.pending {
            if p.end.is_cancelled() || p.viewer.is_cancelled() {
                self.finish("cancelled");
            } else if Instant::now() >= p.until || SystemTime::now() >= p.wall {
                self.finish("expired");
            }
        }
    }

    fn status(&self, id: &str) -> Result<&'static str> {
        if let Some(p) = &self.pending
            && p.request == id
        {
            return Ok(match p.phase {
                Phase::Preparing => "preparing",
                Phase::Offer(_) | Phase::Offered => "pending",
                _ => "claimed",
            });
        }
        self.receipts.get(id).copied().ok_or(Invalid)
    }
}

impl NativeExports {
    pub(crate) fn enabled(&self) -> bool {
        self.live().is_ok()
    }

    pub(super) fn new(machine_id: String, port: u16, stop: CancellationToken) -> Self {
        Self {
            machine_id,
            port,
            stop: stop.child_token(),
            client: OnceLock::new(),
            slot: Mutex::default(),
        }
    }

    /// Stop export admission immediately, even while the controller is still
    /// processing a queued disconnect. Never cancel the parent workspace here.
    pub fn revoke(&self) {
        self.stop.cancel();
        let mut slot = self.slot.lock();
        slot.finish("cancelled");
        *slot = Slot::default();
    }

    fn live(&self) -> Result<parking_lot::MutexGuard<'_, Slot>> {
        let client = self.client.get().ok_or(Forbidden)?;
        let mut slot = self.slot.lock();
        if self.stop.is_cancelled() || !(client.alive)() {
            slot.finish("cancelled");
            slot.ended = None;
            return Err(Stale);
        }
        slot.expire();
        Ok(slot)
    }

    fn wake(&self) {
        if let Some(c) = self.client.get() {
            (c.wake)();
        }
    }

    /// Synchronous admission. No queued command can run against a replacement.
    pub fn send(&self, command: ExportCommand) -> bool {
        use ExportCommand::*;
        let Ok(mut slot) = self.live() else { return false };
        let Some(p) = slot.pending.as_mut() else { return false };
        match command {
            ExportClaim { claim_id }
                if claim_id == p.claim && matches!(p.phase, Phase::Offered) =>
            {
                p.phase = Phase::Claiming
            }
            ExportRead { claim_id, offset }
                if claim_id == p.claim
                    && matches!(p.phase, Phase::Reading)
                    && offset == p.offset
                    && offset < p.bytes.len() =>
            {
                p.phase = Phase::Chunk
            }
            ExportCancel { claim_id }
                if claim_id == p.claim
                    && !matches!(p.phase, Phase::Preparing | Phase::Offer(_)) =>
            {
                slot.finish("cancelled")
            }
            ExportFinish { claim_id, outcome }
                if claim_id == p.claim && matches!(p.phase, Phase::Reading) =>
            {
                let status = match outcome {
                    Outcome::Saved if p.offset == p.bytes.len() => "saved",
                    Outcome::Saved => return false,
                    Outcome::Failed => "failed",
                    Outcome::Unknown => "unknown",
                };
                slot.finish(status);
            }
            _ => return false,
        }
        drop(slot);
        self.wake();
        true
    }

    pub fn take_event(&self) -> Option<ExportEvent> {
        let mut slot = self.live().ok()?;
        if let Some(event) = slot.ended.take() {
            return Some(event);
        }
        let p = slot.pending.as_mut()?;
        let claim_id = p.claim.clone();
        let total = p.bytes.len();
        match &mut p.phase {
            Phase::Offer(_) => {
                let Phase::Offer(event) = std::mem::replace(&mut p.phase, Phase::Offered) else {
                    return None;
                };
                Some(*event)
            }
            Phase::Claiming => {
                p.phase = Phase::Reading;
                Some(ExportEvent::Claimed { claim_id, total })
            }
            Phase::Chunk => {
                let offset = p.offset;
                p.offset = (offset + CHUNK).min(total);
                let base64 = BASE64_STANDARD.encode(&p.bytes[offset..p.offset]);
                p.phase = Phase::Reading;
                Some(ExportEvent::Chunk { claim_id, offset, total, base64 })
            }
            _ => None,
        }
    }
}

/// Reserve before any asynchronous read. A dropped or failed read cannot leave
/// a stageable selection behind. Never reuse a receipt across generations.
struct Reservation {
    exports: Arc<NativeExports>,
    claim: String,
    done: CancellationToken,
}
impl State {
    fn reserve(
        &self,
        scope: &Scope,
        request: String,
        viewer: CancellationToken,
    ) -> Result<Reservation> {
        let exports = self.exports.clone();
        let mut slot = exports.live()?;
        if scope.end.is_cancelled() || viewer.is_cancelled() {
            return Err(Stale);
        }
        if slot.scope != scope.id {
            slot.scope.clone_from(&scope.id);
            slot.receipts.clear();
        }
        if slot.pending.is_some()
            || slot.receipts.len() >= 256
            || slot.receipts.contains_key(&request)
        {
            return Err(Busy);
        }
        let claim = secret().map_err(|_| Unavailable)?;
        let done = CancellationToken::new();
        let end = scope.end.clone();
        let until = Instant::now() + LIFETIME;
        slot.pending = Some(Pending {
            request,
            claim: claim.clone(),
            end: end.clone(),
            viewer: viewer.clone(),
            done: done.clone(),
            until,
            wall: SystemTime::now() + LIFETIME,
            phase: Phase::Preparing,
            offset: 0,
            bytes: Box::default(),
        });
        drop(slot);
        let reservation = Reservation { exports: exports.clone(), claim, done: done.clone() };
        self.engine.jobs.spawn(async move {
            tokio::select! {
                _ = done.cancelled() => {},
                _ = end.cancelled() => {},
                _ = viewer.cancelled() => {},
                _ = tokio::time::sleep_until(until) => {},
            }
            exports.slot.lock().expire();
            exports.wake();
        });
        Ok(reservation)
    }
}

impl Reservation {
    fn offer(
        self,
        source: Source,
        label: &str,
        basename: String,
        mime: &'static str,
        bytes: Box<[u8]>,
    ) -> Result<()> {
        let mut slot = self.exports.live()?;
        let scope_id = slot.scope.clone();
        let p = slot.pending.as_mut().filter(|p| p.claim == self.claim).ok_or(Stale)?;
        let label: String = label
            .chars()
            .filter(|c| {
                !c.is_control()
                    && !matches!(*c,
                        '\u{061c}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}'
                        | '\u{2060}'..='\u{206f}' | '\u{feff}'
                    )
            })
            .take(120)
            .collect();
        let label =
            if label.trim().is_empty() { basename.clone() } else { label.trim().to_owned() };
        p.phase = Phase::Offer(Box::new(ExportEvent::Offer {
            claim_id: p.claim.clone(),
            machine_id: self.exports.machine_id.clone(),
            port: self.exports.port,
            scope_id,
            source,
            label,
            basename,
            mime,
            total: bytes.len(),
        }));
        p.bytes = bytes;
        drop(slot);
        self.exports.wake();
        Ok(())
    }
}
impl Drop for Reservation {
    fn drop(&mut self) {
        let mut slot = self.exports.slot.lock();
        if slot
            .pending
            .as_ref()
            .is_some_and(|p| p.claim == self.claim && matches!(p.phase, Phase::Preparing))
        {
            slot.finish("failed");
        }
    }
}
