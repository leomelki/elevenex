//! What the engine and a helper say to each other: `native/windows/wire.h`,
//! `native/linux/app-host.py` and `native/macos/Pipes.c` are the other ends.
//!
//! From the helper: `u32 size | u16 width | u16 height | u8 flag | bytes`,
//! numbers big-endian. Without bytes it is the receipt for an order, with its id
//! instead of width and height and the outcome as the flag. Id 0 is no receipt
//! but says why a helper stopped showing the app.
//!
//! To the helper: one line for each order.

use crate::input::Input;
use base::{Context, Error, Kind, Result};
use bytes::{BufMut, Bytes, BytesMut};
use serde_json::json;
use tokio::io::{AsyncRead, AsyncReadExt};

const KEY: u8 = 1;
const FRESH: u8 = 2;
const STILL: u8 = 4;
const MESSAGE: u8 = 128;
/// More than any picture of an app takes.
const LARGEST: usize = 8 << 20;

/// What goes in front of a picture on its way to a viewer:
/// `u32 number | u32 scene | u16 width | u16 height | u8 key`.
pub const HEADER: usize = 13;

/// One encoded picture. Only its header was looked at.
pub(crate) struct Picture {
    /// Can be shown without the ones before it.
    pub key: bool,
    /// The first one of other windows or another size.
    pub fresh: bool,
    size: [u8; 4],
    /// With room for [`HEADER`] in front.
    bytes: BytesMut,
}
impl Picture {
    pub fn len(&self) -> usize {
        self.bytes.len() - HEADER
    }
    /// For viewers, who all share these bytes.
    pub fn numbered(mut self, number: u32, scene: u32) -> Bytes {
        let mut header = &mut self.bytes[..HEADER];
        header.put_u32(number);
        header.put_u32(scene);
        header.put_slice(&self.size);
        header.put_u8(self.key.into());
        self.bytes.freeze()
    }
}

pub(crate) enum Heard {
    Picture(Picture),
    /// A PNG somebody asked for.
    Still(u32, Bytes),
    Receipt(u32, u8),
    Message(String),
}

/// `None` at the end. Not cancel-safe: whoever calls it reads nothing else.
pub(crate) async fn hear(from: &mut (impl AsyncRead + Unpin)) -> Result<Option<Heard>> {
    const LOST: &str = "The connection to the app's helper was lost.";
    let mut header = [0; 9];
    match from.read_exact(&mut header).await {
        Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        other => other.context(Kind::Unavailable, LOST)?,
    };
    let [a, b, c, d, w, x, y, z, flag] = header;
    let (size, id) = (u32::from_be_bytes([a, b, c, d]) as usize, u32::from_be_bytes([w, x, y, z]));
    if size == 0 {
        return Ok(Some(Heard::Receipt(id, flag)));
    }
    if size > LARGEST {
        return Err(Error::internal("The app's helper sent too much at once."));
    }
    let front = if flag & (MESSAGE | STILL) == 0 { HEADER } else { 0 };
    let mut bytes = BytesMut::zeroed(front + size);
    from.read_exact(&mut bytes[front..]).await.context(Kind::Unavailable, LOST)?;
    Ok(Some(if flag & MESSAGE != 0 {
        Heard::Message(String::from_utf8_lossy(&bytes).into_owned())
    } else if flag & STILL != 0 {
        Heard::Still(id, bytes.freeze())
    } else {
        let (key, fresh) = (flag & KEY != 0, flag & FRESH != 0);
        Heard::Picture(Picture { key, fresh, size: [w, x, y, z], bytes })
    }))
}

#[derive(Debug)]
pub(crate) enum Order {
    Watch,
    Unwatch,
    /// So many pictures since `Watch` were shown or dropped.
    Shown(u32),
    /// The next picture must not depend on others.
    Whole,
    Release,
    /// For the windows of this scene, counted from 1 since `Watch`. 0 if they
    /// have changed since, and it only lets go of something.
    Act(u32, Input),
    Still,
}

/// How a helper likes to hear it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Tongue {
    /// Words. Knows every order and never gets ahead of who looks.
    Words,
    /// JSON. Shows whole pictures now and then by itself.
    Json { still: bool },
}

impl Tongue {
    pub fn is_paced(self) -> bool {
        self == Self::Words
    }
    /// `None` if it does not know such an order.
    pub fn line(self, id: u32, order: &Order) -> Option<String> {
        let mut line = match self {
            Self::Words => match order {
                Order::Watch => format!("{id} watch"),
                Order::Unwatch => format!("{id} unwatch"),
                Order::Shown(count) => format!("{id} shown {count}"),
                Order::Whole => format!("{id} whole"),
                Order::Release => format!("{id} release"),
                Order::Still => format!("{id} still"),
                Order::Act(scene, input) => {
                    let (kind, rest) = input.words();
                    format!("{id} {kind} {scene} {rest}")
                }
            },
            Self::Json { still } => {
                let plain = |kind| json!({ "id": id, "kind": kind });
                let value = match order {
                    Order::Watch => plain("watch"),
                    Order::Unwatch => plain("unwatch"),
                    Order::Release => plain("release"),
                    Order::Still if still => plain("still"),
                    Order::Shown(_) | Order::Whole | Order::Still => return None,
                    Order::Act(_, input) => {
                        let mut value = serde_json::to_value(input).ok()?;
                        value["id"] = id.into();
                        value
                    }
                };
                value.to_string()
            }
        };
        line.push('\n');
        Some(line)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn reads_what_a_helper_sends() {
        let mut bytes = vec![0, 0, 0, 3, 2, 128, 1, 224, KEY | FRESH, 7, 8, 9];
        bytes.extend([0, 0, 0, 0, 0, 0, 0, 5, 1]);
        bytes.extend([0, 0, 0, 2, 0, 0, 0, 0, MESSAGE, b'h', b'i']);
        bytes.extend([0, 0, 0, 9, 1]);
        let mut from = &bytes[..];
        let Some(Heard::Picture(picture)) = hear(&mut from).await.unwrap() else { panic!() };
        assert!(picture.key && picture.fresh);
        assert_eq!(picture.len(), 3);
        let packet = picture.numbered(258, 4);
        assert_eq!(packet[..], [0, 0, 1, 2, 0, 0, 0, 4, 2, 128, 1, 224, 1, 7, 8, 9]);
        assert!(matches!(hear(&mut from).await.unwrap(), Some(Heard::Receipt(5, 1))));
        assert!(
            matches!(hear(&mut from).await.unwrap(), Some(Heard::Message(text)) if text == "hi")
        );
        assert!(hear(&mut from).await.unwrap().is_none(), "a header that was cut off");
        let huge = [255; 9];
        assert!(hear(&mut &huge[..]).await.is_err());
    }
}
