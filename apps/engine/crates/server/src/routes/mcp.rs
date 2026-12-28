//! The tools that agents call.

use crate::{
    app::App,
    web::{Access, Answer, Body, Call, Principal, Route, Within, reply::with_status},
};
use axum::body::Body as Content;
use base::{Error, Result};
use futures_util::stream;
use http::{HeaderValue, StatusCode, header};
use mcp::{Reply, Stream};
use std::{io, sync::Arc};

pub fn routes() -> Vec<Route> {
    let agent = Access::Agent;
    vec![
        // Some tools wait for other conversations, for as long as that takes.
        Route::post("/api/mcp", agent, call)
            .takes(Body::Json(mcp::MOST_BYTES))
            .within(Within::Open),
        // Clients try whether there is a channel for messages of our own, and
        // say goodbye. There are no sessions that either could refer to.
        Route::get("/api/mcp", agent, not_offered),
        Route::delete("/api/mcp", agent, not_offered),
    ]
}

async fn call(app: Arc<App>, call: Call) -> Result<Answer> {
    let Principal::Agent(session) = call.who else {
        return Err(Error::forbidden("Only agents can call tools."));
    };
    Ok(match app.tools.handle(session, &call.body).await {
        Reply::Accepted => Answer::Whole(with_status(StatusCode::ACCEPTED, Content::empty())),
        Reply::Message(message) => Answer::Json(message.into()),
        Reply::Stream(waiting) => stream_of(waiting, call),
    })
}

/// Ends with the answer, or with the engine. When the agent goes away nobody
/// waits any more; what its tool has begun goes on.
fn stream_of(waiting: Stream, call: Call) -> Answer {
    let pieces = stream::unfold((waiting, call), |(mut waiting, call)| async move {
        let piece = tokio::select! {
            biased;
            () = call.over.cancelled() => Err(io::Error::other("the engine is closing")),
            piece = waiting.next() => Ok(piece?),
        };
        Some((piece, (waiting, call)))
    });
    let mut response = with_status(StatusCode::OK, Content::from_stream(pieces));
    let events = HeaderValue::from_static("text/event-stream");
    response.headers_mut().insert(header::CONTENT_TYPE, events);
    Answer::Whole(response)
}

async fn not_offered(_: Arc<App>, _: Call) -> Result<Answer> {
    let mut response = with_status(StatusCode::METHOD_NOT_ALLOWED, Content::empty());
    response.headers_mut().insert(header::ALLOW, HeaderValue::from_static("POST"));
    Ok(Answer::Whole(response))
}
