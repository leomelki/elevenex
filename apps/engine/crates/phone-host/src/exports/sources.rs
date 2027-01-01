use super::*;
use http::StatusCode;
use validate::{SAFE, check};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Report {
    request_id: String,
    task_id: u64,
    artefact_id: String,
    revision: u64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Operation {
    request_id: String,
}

fn request_id(id: &str) -> Result<()> {
    check(
        validate::uuid(id)
            && id.as_bytes()[14] == b'4'
            && matches!(id.as_bytes()[19], b'8' | b'9' | b'a' | b'b'),
    )
}

pub(crate) async fn request(
    state: &State,
    scope: &Scope,
    path: &str,
    data: &[u8],
) -> Result<(StatusCode, Value)> {
    state.require(&scope.id)?;
    let (code, id, status) = if path == "exports" {
        let report: Report = serde_json::from_slice(data).map_err(|_| Invalid)?;
        request_id(&report.request_id)?;
        check((1..=SAFE).contains(&report.task_id) && (1..=SAFE).contains(&report.revision))?;
        artefacts::name(&report.artefact_id)?;
        let id = report.request_id.clone();
        let selection = state.reserve(scope, id.clone(), scope.end.clone())?;
        let done = selection.done.clone();
        tokio::select! {
            biased;
            _ = done.cancelled() => {
                let status = state.exports.live()?.status(&id)?;
                (StatusCode::OK, id, status)
            },
            result = report.stage(state, scope, selection) => {
                result?;
                (StatusCode::ACCEPTED, id, "pending")
            },
        }
    } else {
        let Operation { request_id: id } = serde_json::from_slice(data).map_err(|_| Invalid)?;
        request_id(&id)?;
        let mut slot = state.exports.live()?;
        if scope.end.is_cancelled() {
            return Err(Stale);
        }
        check(slot.scope == scope.id)?;
        if path == "exports/cancel" && slot.pending.as_ref().is_some_and(|p| p.request == id) {
            slot.finish("cancelled");
        }
        let status = slot.status(&id)?;
        (StatusCode::OK, id, status)
    };
    Ok((code, json!({"requestId":id,"status":status})))
}

impl Report {
    async fn stage(self, state: &State, scope: &Scope, selection: Reservation) -> Result<()> {
        let Self { task_id, artefact_id, revision, .. } = self;
        let document = routes::Native::Document(task_id, &artefact_id, Some(revision));
        let limit = document.limit();
        let _budget =
            state.budget.clone().try_acquire_many_owned(limit as u32).map_err(|_| Busy)?;
        let path = format!(
            "/api/desktop-workspace/tasks/{task_id}/artefacts/{artefact_id}?revision={revision}"
        );
        let reply = state
            .engine
            .request(Request::get(path).header("accept", "application/json"), None)
            .await?;
        if reply.response.status() != StatusCode::OK {
            return Err(Unavailable);
        }
        let mut value =
            document.project(reply.json(limit).await?, &scope.id).map_err(|_| Unavailable)?;
        state.require(&scope.id)?;
        if !matches!(value["artefact"]["format"].as_str(), Some("text" | "markdown" | "chart")) {
            return Err(Forbidden);
        }
        let Value::String(content) = value["content"].take() else { return Err(Unavailable) };
        let basename = format!("report-{artefact_id}-r{revision}.txt");
        selection.offer(
            Source::Artefact { task_id, artefact_id, revision },
            value["artefact"]["title"].as_str().ok_or(Unavailable)?,
            basename,
            "text/plain",
            content.into_bytes().into_boxed_slice(),
        )
    }
}

/// Rust-only input from a trusted task-browser adapter after checking the
/// selected workflow, ownership and complete bytes on its original viewer.
/// No Deserialize, paths, destination, URLs or renderer transport.
pub struct VerifiedDownload {
    pub label: String,
    pub origin: Option<String>,
    pub bytes: Box<[u8]>,
}

pub struct DownloadSelection {
    reservation: Reservation,
    task_id: u64,
}

impl PhoneHost {
    /// Reserve at explicit selection, before reading. The adapter owns viewer_end
    /// and must cancel it on viewer replacement, failed verification or loss.
    pub fn select_download(
        &self,
        scope_id: &str,
        task_id: u64,
        operation: &str,
        viewer_end: CancellationToken,
    ) -> Option<DownloadSelection> {
        self.state.select_download(scope_id, task_id, operation, viewer_end)
    }
}
impl State {
    pub(crate) fn select_download(
        &self,
        scope_id: &str,
        task_id: u64,
        operation: &str,
        viewer_end: CancellationToken,
    ) -> Option<DownloadSelection> {
        request_id(operation).ok()?;
        if !(1..=SAFE).contains(&task_id) {
            return None;
        }
        let scope = self.require(scope_id).ok()?;
        let reservation = self.reserve(&scope, operation.to_owned(), viewer_end).ok()?;
        Some(DownloadSelection { reservation, task_id })
    }
}
impl DownloadSelection {
    pub(crate) fn done(&self) -> CancellationToken {
        self.reservation.done.clone()
    }
    pub const LIMIT: usize = 32 * MIB;
    pub async fn cancelled(&self) {
        self.reservation.done.cancelled().await;
    }

    /// Consumes this selection. The untrusted original name is for display only.
    pub fn offer_verified(self, download: VerifiedDownload) -> bool {
        let VerifiedDownload { label, origin, bytes } = download;
        if bytes.is_empty()
            || bytes.len() > Self::LIMIT
            || label.len() > 1024
            || origin.as_deref().is_some_and(|o| !site(o))
        {
            return false;
        }
        self.reservation
            .offer(
                Source::Download { task_id: self.task_id, origin },
                &label,
                format!("download-{}.bin", self.task_id),
                "application/octet-stream",
                bytes,
            )
            .is_ok()
    }
}

pub(crate) fn site(origin: &str) -> bool {
    if origin.len() > 300 {
        return false;
    }
    let Ok(uri) = origin.parse::<http::Uri>() else { return false };
    let (Some(scheme @ ("http" | "https")), Some(authority)) = (uri.scheme_str(), uri.authority())
    else {
        return false;
    };
    let host = authority.host();
    let port = authority.port_u16().map(|p| format!(":{p}")).unwrap_or_default();
    !host.is_empty()
        && host.bytes().all(|b| b.is_ascii_alphanumeric() || b".-:[]".contains(&b))
        && origin == format!("{scheme}://{host}{port}")
}
