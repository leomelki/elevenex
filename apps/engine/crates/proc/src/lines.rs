use base::{Context, Error, Kind, Result};
use bytes::{Bytes, BytesMut};
use memchr::memchr;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// Reads newline-delimited messages without copying them.
pub struct Lines<R> {
    source: R,
    buffer: BytesMut,
    /// Bytes of `buffer` already searched for a newline.
    searched: usize,
    limit: usize,
}

impl<R: AsyncRead + Unpin> Lines<R> {
    /// `limit` bounds one line, and with it the memory used.
    pub fn new(source: R, limit: usize) -> Self {
        Self { source, buffer: BytesMut::new(), searched: 0, limit }
    }

    /// The next non-empty line without its line ending, or `None` at the end.
    /// A final line without a newline is returned. Cancel-safe.
    pub async fn next(&mut self) -> Result<Option<Bytes>> {
        loop {
            if let Some(found) = memchr(b'\n', &self.buffer[self.searched..]) {
                let mut line = self.buffer.split_to(self.searched + found + 1);
                self.searched = 0;
                line.truncate(line.len() - 1);
                if let Some(line) = Self::trimmed(line) {
                    return Ok(Some(line));
                }
                continue;
            }
            self.searched = self.buffer.len();
            if self.buffer.len() > self.limit {
                return Err(Error::too_large("A process sent a message that is too large.")
                    .code("line-too-large"));
            }
            self.buffer.reserve(16 * 1024);
            let read = self
                .source
                .read_buf(&mut self.buffer)
                .await
                .context(Kind::Internal, "The connection to a process was lost.")?;
            if read == 0 {
                self.searched = 0;
                return Ok(Self::trimmed(self.buffer.split()));
            }
        }
    }

    fn trimmed(mut line: BytesMut) -> Option<Bytes> {
        if line.last() == Some(&b'\r') {
            line.truncate(line.len() - 1);
        }
        (!line.is_empty()).then(|| line.freeze())
    }
}

/// Write one message and its newline in a single call, so that concurrent
/// owners taking turns can never interleave halves.
pub async fn write_json_line<W, T>(sink: &mut W, message: &T) -> Result<()>
where
    W: AsyncWrite + Unpin,
    T: serde::Serialize + ?Sized,
{
    let mut line = serde_json::to_vec(message)?;
    line.push(b'\n');
    let lost = "The connection to a process was lost.";
    sink.write_all(&line).await.context(Kind::Unavailable, lost)?;
    sink.flush().await.context(Kind::Unavailable, lost)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn splits_lines_across_reads() {
        let source = tokio_test_reader(&["{\"a\"", ":1}\r\n\n{}", "\n", "tail"]);
        let mut lines = Lines::new(source, 100);
        let mut seen = Vec::new();
        while let Some(line) = lines.next().await.unwrap() {
            seen.push(String::from_utf8(line.to_vec()).unwrap());
        }
        assert_eq!(seen, ["{\"a\":1}", "{}", "tail"]);
    }

    #[tokio::test]
    async fn refuses_an_endless_line() {
        let mut lines = Lines::new(tokio::io::repeat(b'x'), 50_000);
        assert!(lines.next().await.unwrap_err().has_code("line-too-large"));
    }

    fn tokio_test_reader(parts: &[&str]) -> impl AsyncRead + Unpin + use<> {
        let (reader, mut writer) = tokio::io::duplex(64);
        let parts: Vec<String> = parts.iter().map(|part| (*part).to_owned()).collect();
        tokio::spawn(async move {
            for part in parts {
                writer.write_all(part.as_bytes()).await.unwrap();
                tokio::task::yield_now().await;
            }
            writer.shutdown().await.unwrap();
        });
        reader
    }
}
