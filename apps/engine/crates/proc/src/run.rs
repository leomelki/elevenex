use crate::{Exit, Spec};
use base::{Error, Result};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

/// What a finished command produced.
#[derive(Debug)]
pub struct Output {
    pub exit: Exit,
    pub stdout: Vec<u8>,
    /// The start of stderr; the rest is drained and dropped.
    pub stderr: String,
}

/// Run to completion and collect stdout, at most `limit` bytes of it. More
/// than that is an error with the code `output-too-large`, never a silent cut.
/// Cancelling, or passing `deadline`, ends the process tree.
pub async fn run(spec: &Spec, limit: usize, deadline: Duration) -> Result<Output> {
    run_with_input(spec, Vec::new(), limit, deadline).await
}

pub async fn run_with_input(
    spec: &Spec,
    input: Vec<u8>,
    limit: usize,
    deadline: Duration,
) -> Result<Output> {
    let work = async {
        let mut child = spec.spawn()?;
        let (stdin, stdout, stderr) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take());
        let write = async {
            if let Some(mut stdin) = stdin
                && !input.is_empty()
            {
                // The process may exit without reading everything. Its exit
                // code says whether that was a problem.
                let _ = stdin.write_all(&input).await;
                let _ = stdin.shutdown().await;
            }
        };
        let (stdout, stderr, ()) =
            tokio::join!(collect(stdout, limit), collect(stderr, 16 * 1024), write);
        if stdout.cut {
            return Err(Error::too_large("A command produced more output than expected.")
                .code("output-too-large"));
        }
        let exit = child.wait().await?;
        Ok(Output {
            exit,
            stdout: stdout.bytes,
            stderr: String::from_utf8_lossy(&stderr.bytes).trim().to_owned(),
        })
    };
    tokio::time::timeout(deadline, work).await.unwrap_or_else(|_| {
        let name = spec.program().file_stem().unwrap_or_default().to_string_lossy();
        Err(Error::timeout(format!("{name} did not finish in time.")).code("command-timeout"))
    })
}

struct Collected {
    bytes: Vec<u8>,
    cut: bool,
}

/// Keep the first `limit` bytes and drain the rest so the process never blocks.
async fn collect(source: Option<impl AsyncRead + Unpin>, limit: usize) -> Collected {
    let mut kept = Collected { bytes: Vec::new(), cut: false };
    let Some(mut source) = source else { return kept };
    let mut chunk = vec![0u8; 32 * 1024];
    while let Ok(read @ 1..) = source.read(&mut chunk).await {
        let room = limit.saturating_sub(kept.bytes.len()).min(read);
        kept.bytes.extend_from_slice(&chunk[..room]);
        kept.cut |= room < read;
    }
    kept
}
