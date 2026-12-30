//! Answers and refusals as HTTP.

use super::{Principal, clients::Role};
use axum::body::Body;
use base::{Context, Error, Kind, Result};
use bytes::Bytes;
use flate2::{Compression, write::GzEncoder};
use http::{HeaderValue, Response, StatusCode, header};
use serde::Serialize;
use std::io::Write;

/// Below this compression costs more than it saves.
const WORTH: usize = 2048;
/// Above this it would hold up everybody else on the thread.
const HEAVY: usize = 256 * 1024;

pub enum Answer {
    Json(Bytes),
    Nothing,
    /// A stream, file or upgrade that brings its own headers.
    Whole(Response<Body>),
}

impl Answer {
    pub fn json(value: &impl Serialize) -> Result<Self> {
        Ok(Self::Json(serde_json::to_vec(value)?.into()))
    }
    /// What a change without a result of its own answers.
    pub fn accepted() -> Self {
        Self::Json(Bytes::from_static(br#"{"accepted":true}"#))
    }

    pub async fn into_response(self, gzip: bool) -> Result<Response<Body>> {
        Ok(match self {
            Self::Nothing => with_status(StatusCode::NO_CONTENT, Body::empty()),
            Self::Whole(response) => response,
            Self::Json(bytes) if gzip && bytes.len() >= WORTH => {
                let packed = if bytes.len() > HEAVY {
                    tokio::task::spawn_blocking(move || pack(&bytes))
                        .await
                        .context(Kind::Internal, "The reply could not be prepared.")??
                } else {
                    pack(&bytes)?
                };
                let mut response = json(StatusCode::OK, packed.into());
                let headers = response.headers_mut();
                headers.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
                headers.append(header::VARY, HeaderValue::from_static("Accept-Encoding"));
                response
            }
            Self::Json(bytes) => json(StatusCode::OK, bytes),
        })
    }
}

fn pack(bytes: &[u8]) -> Result<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::with_capacity(bytes.len() / 4), Compression::fast());
    encoder.write_all(bytes)?;
    Ok(encoder.finish()?)
}

pub fn with_status(status: StatusCode, body: Body) -> Response<Body> {
    let mut response = Response::new(body);
    *response.status_mut() = status;
    response
}

fn json(status: StatusCode, bytes: Bytes) -> Response<Body> {
    let mut response = with_status(status, Body::from(bytes));
    let json = HeaderValue::from_static("application/json");
    response.headers_mut().insert(header::CONTENT_TYPE, json);
    response
}

/// The one translation of errors to HTTP. `changing` is set for requests that
/// were to change something.
///
/// After a change, the desktop reads 5xx as "nobody knows whether it was done"
/// and tells the person to look. So what is certain must not be one: a push
/// that could not sign in has not happened.
pub fn status(error: &Error, changing: bool) -> StatusCode {
    // The outcome of the first two is not known, and the last is not about a change.
    let stays = ["closing", "delivery-unconfirmed", "not-available"];
    let certain = error.code_str().is_some_and(|code| !stays.contains(&code));
    if changing && certain && error.kind() == Kind::Unavailable {
        return StatusCode::CONFLICT;
    }
    if error.has_code("archived") {
        // The conversation is over for good. A stream must not be tried again.
        return StatusCode::GONE;
    }
    match error.kind() {
        Kind::Invalid => StatusCode::BAD_REQUEST,
        Kind::Forbidden => StatusCode::FORBIDDEN,
        Kind::NotFound => StatusCode::NOT_FOUND,
        Kind::Conflict => StatusCode::CONFLICT,
        Kind::TooLarge => StatusCode::PAYLOAD_TOO_LARGE,
        Kind::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
        Kind::Timeout => StatusCode::GATEWAY_TIMEOUT,
        Kind::Internal => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

const REFUSED: &str = "The request was refused.";

pub fn refuse(error: &Error, who: &Principal, changing: bool) -> Response<Body> {
    refuse_with(status(error, changing), Some(error), who)
}

/// A window with the whole workspace may show the message, which is written for
/// people. It names files, branches and tasks, so a window that sees only one
/// task learns no more than the reason of a conflict, and a stranger nothing.
pub fn refuse_with(status: StatusCode, error: Option<&Error>, who: &Principal) -> Response<Body> {
    #[derive(Serialize)]
    struct Refusal<'a> {
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<&'a str>,
        message: &'a str,
    }
    let code = error.and_then(Error::code_str);
    let refusal = match who {
        Principal::Client(client) if client.role != Role::Workspace => {
            Refusal { code: code.filter(|_| status == StatusCode::CONFLICT), message: REFUSED }
        }
        Principal::Anyone => Refusal { code: None, message: REFUSED },
        _ => Refusal { code, message: error.map_or(REFUSED, Error::message) },
    };
    json(status, serde_json::to_vec(&refusal).unwrap_or_default().into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::web::clients::Client;
    use base::{Millis, TaskId};
    use http_body_util::BodyExt;
    use std::sync::Arc;

    #[tokio::test]
    async fn only_who_sees_the_workspace_reads_the_message() {
        let window = |role| {
            let (scope, ended) = (String::new(), Default::default());
            Principal::Client(Arc::new(Client { role, scope, expires: Millis::now(), ended }))
        };
        let text = async |error: &Error, who: &Principal| {
            let body = refuse(error, who, false).into_body().collect().await.unwrap().to_bytes();
            String::from_utf8(body.to_vec()).unwrap()
        };
        let busy = Error::conflict("“Other task” is busy.").code("task-busy");
        let offline = Error::unavailable("C:\\secret is offline.").code("offline");
        let whole = window(Role::Workspace);
        assert!(text(&busy, &whole).await.contains("“Other task” is busy."));
        assert!(text(&offline, &whole).await.contains("secret"));
        let review = window(Role::Review(TaskId::from_row(1)));
        let seen = text(&busy, &review).await;
        assert!(seen.contains("task-busy") && !seen.contains("Other task"), "{seen}");
        assert!(!text(&offline, &review).await.contains("offline"));
        assert!(!text(&busy, &Principal::Anyone).await.contains("busy"));
    }

    #[test]
    fn only_what_is_unsure_looks_unsure() {
        let offline = Error::unavailable("No network.").code("git-offline");
        assert_eq!(status(&offline, true), StatusCode::CONFLICT);
        assert_eq!(status(&offline, false), StatusCode::SERVICE_UNAVAILABLE);
        for error in [
            Error::unavailable("Closing.").code("closing"),
            Error::unavailable("The agent may have it.").code("delivery-unconfirmed"),
            Error::unavailable("Something."),
            Error::timeout("Still at it.").code("still-running"),
        ] {
            assert!(status(&error, true).is_server_error(), "{error:?}");
        }
    }
}
