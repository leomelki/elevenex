//! Server-sent events.
//!
//! An event is made when the connection can take it, from everything that
//! happened since the last one. A slow reader gets fewer and larger ones and
//! nothing piles up here.

use super::{Answer, Call, reply::with_status};
use axum::body::Body;
use base::Result;
use bytes::Bytes;
use flate2::{Compression, write::GzEncoder};
use futures_util::stream;
use http::{HeaderValue, StatusCode, header};
use serde::Serialize;
use std::{
    io::{self, Write},
    time::Duration,
};

/// The desktop takes a silence of half a minute for a lost connection.
const HEARTBEAT: Duration = Duration::from_secs(12);

pub trait Source: Send + 'static {
    /// The next event. An error ends the stream, and the reader asks again.
    /// Dropped and called again when nothing comes for a while.
    fn next(&mut self) -> impl Future<Output = Result<Event>> + Send;
}

pub struct Event(Vec<u8>);

impl Event {
    /// `id` is what the reader sends back to go on after this event.
    pub fn new(id: &str, name: &str, data: &impl Serialize) -> Result<Self> {
        let mut frame = format!("id: {id}\nevent: {name}\ndata: ").into_bytes();
        serde_json::to_writer(&mut frame, data)?;
        frame.extend_from_slice(b"\n\n");
        Ok(Self(frame))
    }
}

/// Where a reader that was connected before wants to go on.
pub fn position(call: &Call) -> Option<&str> {
    call.header("last-event-id").filter(|id| !id.is_empty())
}

pub fn answer(call: Call, source: impl Source) -> Answer {
    let packed = call.gzip;
    let mut response = with_status(StatusCode::OK, Body::empty());
    let headers = response.headers_mut();
    let mut say = |name, value| headers.insert(name, HeaderValue::from_static(value));
    say(header::CONTENT_TYPE, "text/event-stream; charset=utf-8");
    say(header::CACHE_CONTROL, "no-cache, no-transform");
    if packed {
        say(header::CONTENT_ENCODING, "gzip");
    }
    let encoder = packed.then(|| GzEncoder::new(Vec::new(), Compression::fast()));
    let writer = Writer { source, encoder, call, greeted: false };
    *response.body_mut() = Body::from_stream(stream::unfold(Some(writer), step));
    Answer::Whole(response)
}

struct Writer<S> {
    source: S,
    encoder: Option<GzEncoder<Vec<u8>>>,
    /// Also holds the place among open streams.
    call: Call,
    greeted: bool,
}

type Piece = io::Result<Bytes>;

/// The next piece of the body. `None` instead of a writer ends it.
async fn step<S: Source>(writer: Option<Writer<S>>) -> Option<(Piece, Option<Writer<S>>)> {
    let mut writer = writer?;
    if !std::mem::replace(&mut writer.greeted, true) {
        return Some((writer.pack(b": connected\n\n"), Some(writer)));
    }
    let event = tokio::select! {
        biased;
        // Cut, not ended: the reader must not take this for the end.
        () = writer.call.over.cancelled() => {
            return Some((Err(io::Error::other("the connection is over")), None));
        }
        event = tokio::time::timeout(HEARTBEAT, writer.source.next()) => event,
    };
    let piece = match event {
        Err(_) => writer.pack(b": keepalive\n\n"),
        Ok(Ok(Event(frame))) => writer.pack(&frame),
        Ok(Err(error)) => {
            // Archived or deleted, for example. The reader asks again and is told so.
            tracing::debug!(?error, "a stream has ended");
            let end = writer.encoder.take().map(GzEncoder::finish)?;
            return Some((end.map(Bytes::from), None));
        }
    };
    let go_on = piece.is_ok().then_some(writer);
    Some((piece, go_on))
}

impl<S> Writer<S> {
    /// Every piece can be read as soon as it arrives.
    fn pack(&mut self, piece: &[u8]) -> Piece {
        let Some(encoder) = &mut self.encoder else { return Ok(Bytes::copy_from_slice(piece)) };
        encoder.write_all(piece)?;
        encoder.flush()?;
        Ok(std::mem::take(encoder.get_mut()).into())
    }
}
