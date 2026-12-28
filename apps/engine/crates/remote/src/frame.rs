//! The frames between a desktop and the bridge on another machine.
//!
//! ```text
//!  1 byte kind │ 4 bytes channel │ 4 bytes length │ body      big-endian
//! ```
//!
//! Over SSH both ends are of the same version, because the desktop starts the
//! bridge that it brought. Over Connect they may differ: only [`Kind::News`] and
//! its `protocol` have to stay as they are.

use base::{Error, Result};
use bytes::{BufMut, Bytes, BytesMut};
use std::io;
use tokio::io::{AsyncRead, AsyncReadExt};

/// Nothing is longer than this, in either direction.
pub const LONGEST: usize = 64 * 1024;
pub const HEAD: usize = 9;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Kind {
    /// To the desktop, JSON: what the bridge is doing.
    News = 0,
    /// To the bridge, JSON: what the person wants.
    Order = 1,
    /// To the bridge: connect to the target in the body. Data may follow at once.
    Open = 2,
    Opened = 3,
    Data = 4,
    /// Nothing more comes on this channel from this side.
    End = 5,
    /// The channel is over, or could not be opened.
    Close = 6,
    /// `u32`: so many bytes of the channel were used, and as many may follow.
    Credit = 7,
    /// `u32`: so many bytes of data, of any channel, have arrived.
    Arrived = 8,
    /// Answered with the same body.
    Ping = 9,
    Pong = 10,
}

impl Kind {
    fn of(byte: u8) -> Option<Self> {
        use Kind::{Arrived, Close, Credit, Data, End, News, Open, Opened, Order, Ping, Pong};
        let all = [News, Order, Open, Opened, Data, End, Close, Credit, Arrived, Ping, Pong];
        all.get(usize::from(byte)).copied()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Frame {
    pub kind: Kind,
    /// 0 for what concerns the whole connection.
    pub channel: u32,
    pub body: Bytes,
}

impl Frame {
    pub fn new(kind: Kind, channel: u32, body: Bytes) -> Self {
        Self { kind, channel, body }
    }
    pub fn number(kind: Kind, channel: u32, number: usize) -> Self {
        let number = u32::try_from(number).unwrap_or(u32::MAX);
        Self::new(kind, channel, Bytes::copy_from_slice(&number.to_be_bytes()))
    }

    pub fn write(&self, into: &mut BytesMut) {
        into.reserve(HEAD + self.body.len());
        into.put_u8(self.kind as u8);
        into.put_u32(self.channel);
        into.put_u32(self.body.len() as u32);
        into.put_slice(&self.body);
    }

    /// `None` at the end of the input.
    pub async fn read(from: &mut (impl AsyncRead + Unpin)) -> Result<Option<Self>> {
        let mut head = [0; HEAD];
        match from.read_exact(&mut head).await {
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
            read => read?,
        };
        let number =
            |at: usize| u32::from_be_bytes([head[at], head[at + 1], head[at + 2], head[at + 3]]);
        let (channel, length) = (number(1), number(5) as usize);
        let Some(kind) = Kind::of(head[0]).filter(|_| length <= LONGEST) else {
            return Err(malformed());
        };
        let mut body = BytesMut::zeroed(length);
        match from.read_exact(&mut body).await {
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
            read => read?,
        };
        Ok(Some(Self { kind, channel, body: body.freeze() }))
    }

    pub fn as_number(&self) -> Result<usize> {
        let number = <[u8; 4]>::try_from(&*self.body).map_err(|_| malformed())?;
        Ok(u32::from_be_bytes(number) as usize)
    }
}

pub fn malformed() -> Error {
    Error::invalid("The desktop and this machine do not understand each other.").code("malformed")
}
