//! What became of code.

use crate::requests::Request;
use base::{Context, Error, Kind, Result};
use base64::{Engine, prelude::BASE64_STANDARD};
use bytes::Bytes;
use serde::{Deserialize, Serialize};
use serde_json::{Value, value::RawValue};

/// Which browser it was.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Place {
    /// The one in the desktop, in front of the person.
    Desktop,
    /// One that runs unseen. A desktop may show it.
    Background,
}

#[derive(Clone, Debug)]
pub struct Outcome {
    pub place: Place,
    /// Whether a person can see the browser now.
    pub watched: bool,
    /// Another one than last time means that the code's memory began anew.
    pub sandbox: String,
    pub value: Value,
    pub logs: Vec<String>,
    pub pictures: Vec<Picture>,
    /// What the code asked a person for.
    pub requests: Vec<Request>,
    pub failure: Option<Failure>,
}

/// The code ended early. What it had done by then stays done.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Failure {
    pub message: String,
    /// It was stopped from outside, perhaps in the middle of an action.
    pub unsure: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Picture {
    pub mime: String,
    pub bytes: Bytes,
    pub width: u32,
    pub height: u32,
}

impl Outcome {
    /// Read what a desktop or the host sent. Both keep to limits of their own;
    /// one that does not is not believed.
    pub(crate) fn read(place: Place, watched: bool, raw: &RawValue) -> Result<Self> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            sandbox_id: String,
            #[serde(default)]
            value: Value,
            #[serde(default)]
            logs: Vec<String>,
            #[serde(default)]
            images: Vec<Image>,
            #[serde(default)]
            requests: Vec<Request>,
            error: Option<Ended>,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Image {
            data: String,
            mime_type: String,
            width: u32,
            height: u32,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Ended {
            message: String,
            outcome_unknown: bool,
        }
        let raw: Raw = serde_json::from_str(raw.get()).context(Kind::Internal, UNREADABLE)?;
        let pictures =
            raw.images.into_iter().take(4).map(|image| {
                Picture::decode(image.mime_type, &image.data, image.width, image.height)
            });
        Ok(Self {
            place,
            watched,
            sandbox: raw.sandbox_id,
            value: raw.value,
            logs: raw.logs,
            pictures: pictures.collect::<Result<_>>()?,
            requests: raw.requests,
            failure: raw
                .error
                .map(|error| Failure { message: error.message, unsure: error.outcome_unknown }),
        })
    }
}

const UNREADABLE: &str = "The browser sent a result that cannot be read. The code may have run.";

impl Picture {
    pub(crate) fn decode(mime: String, data: &str, width: u32, height: u32) -> Result<Self> {
        if !matches!(mime.as_str(), "image/png" | "image/jpeg") {
            return Err(Error::internal(UNREADABLE));
        }
        let bytes = BASE64_STANDARD.decode(data).context(Kind::Internal, UNREADABLE)?.into();
        Ok(Self { mime, bytes, width, height })
    }
}
