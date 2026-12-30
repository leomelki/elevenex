//! One view of a terminal: a window, or later a phone.
//!
//! A view pulls. It is told where the output goes on and says how far it has
//! drawn, so a slow one holds up neither the program nor another view. One that
//! was left behind for good gets the screen as it is now instead of what led
//! to it.

use crate::{
    Size,
    history::{Next, Place, Snapshot},
    terminal::{Keyboard, Phase, State, Terminal, TerminalRow},
};
use base::{Error, Result};
use bytes::{BufMut, Bytes, BytesMut};
use serde::{Deserialize, Serialize};
use std::{collections::VecDeque, sync::Arc, time::Duration};
use tokio::{sync::watch, time::Instant};

/// Output sent but not yet drawn.
const WINDOW: u64 = 128 * 1024;
/// Output in one frame.
const PIECE: usize = 32 * 1024;
/// While output keeps coming in small pieces, collect it for this long. Timers
/// on Windows may take four times as long.
const GATHER: Duration = Duration::from_millis(4);
/// But never delay the first frames after a pause. The echo of a key is often
/// drawn in several steps.
const PAUSE: Duration = Duration::from_millis(16);
const AT_ONCE: u8 = 6;
/// Input in one message. A paste is sent as several.
const INPUT: usize = 64 * 1024;

/// What a view has to be told.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Frame {
    /// Output from offset `at` on, printed at `size`. Without data when only the
    /// size or the prompt is new.
    Output {
        at: u64,
        size: Size,
        /// Commands whose output starts within this piece: id and offset.
        commands: Vec<(u64, u64)>,
        /// Where the prompt ends, if this is all there is and what is typed at
        /// it may be drawn before the shell echoes it.
        prompt: Option<u64>,
        #[serde(skip)]
        data: Bytes,
    },
    /// Start over: `data` clears the view and draws the terminal as it is after
    /// the output up to `at`.
    Snapshot {
        at: u64,
        size: Size,
        #[serde(skip)]
        data: Bytes,
    },
    /// The terminal's row changed. One that says it has ended comes after all
    /// output, unless it is the very first frame.
    Row { row: Box<TerminalRow> },
    /// Whether typing here reaches the program.
    Control { writable: bool },
    /// Input up to this message has reached the program's terminal.
    Accepted { sequence: u64 },
    /// This input was dropped: something else has the keyboard, or it is full.
    Refused { sequence: u64, code: String, message: String },
    /// The terminal was closed, or its program was started anew. The last frame.
    Closed,
}

/// What a view says.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Message {
    /// Everything before this offset has been drawn. Sent at least once per
    /// 64 KiB, and after a snapshot.
    Drawn { at: u64 },
    /// `sequence` counts up from 1. With `binary`, each character stands for
    /// one byte: some mouse reports are not text.
    Input {
        sequence: u64,
        data: String,
        #[serde(default)]
        binary: bool,
    },
    /// Only the view with the focus decides on the size.
    Resize { size: Size },
    /// The person turned to this view.
    Focus,
}

impl Frame {
    /// One binary message: the length of the JSON as 32 bits, little-endian,
    /// the JSON, and then the raw output.
    pub fn encode(&self) -> Result<Bytes> {
        let data = match self {
            Self::Output { data, .. } | Self::Snapshot { data, .. } => data.as_ref(),
            _ => &[],
        };
        let mut message = BytesMut::with_capacity(data.len() + 256);
        message.put_u32_le(0);
        serde_json::to_writer((&mut message).writer(), self)?;
        let header = u32::try_from(message.len() - 4)
            .map_err(|_| Error::internal("A terminal message is too large."))?;
        message[..4].copy_from_slice(&header.to_le_bytes());
        message.put_slice(data);
        Ok(message.freeze())
    }
}

pub struct Viewer {
    terminal: Arc<Terminal>,
    id: u64,
    changes: watch::Receiver<()>,
    /// Everything before this was sent.
    sent: Place,
    drawn: u64,
    /// A snapshot is on its way; nothing else is until it was drawn.
    restoring: bool,
    /// Input handed over but not yet written: where it ends, and its number.
    typed: VecDeque<(u64, u64)>,
    sequence: u64,
    refused: VecDeque<Frame>,
    writable: bool,
    row: Option<TerminalRow>,
    prompt: Option<u64>,
    last_output: Option<Instant>,
    /// Frames that may still go out at once.
    at_once: u8,
    /// Until when output is held back to go out with what follows.
    gathering: Option<Instant>,
    closed: bool,
}

/// What a view shows when it attaches.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Start {
    Blank,
    /// This generation, up to an offset.
    At(u64),
    /// Something else, which has to be cleared.
    Stale,
}

impl Viewer {
    pub(crate) fn attach(terminal: Arc<Terminal>, start: Start) -> Self {
        let changes = terminal.changes();
        let (id, sent) = {
            let mut state = terminal.state();
            let id = state.viewers.iter().max().map_or(1, |last| last + 1);
            state.viewers.push(id);
            // Whoever opens a terminal wants to use it.
            state.focus = Some(id);
            let sent = match start {
                Start::Blank => Place { at: 0, sizes: 0 },
                Start::At(at) => state.history.place(at),
                // No output gets there, so a snapshot is the only way on.
                Start::Stale => Place { at: u64::MAX, sizes: 0 },
            };
            (id, sent)
        };
        terminal.changed();
        terminal.watch_services();
        Self {
            terminal,
            id,
            changes,
            sent,
            drawn: sent.at,
            restoring: false,
            typed: VecDeque::new(),
            sequence: 0,
            refused: VecDeque::new(),
            writable: false,
            row: None,
            prompt: None,
            last_output: None,
            at_once: AT_ONCE,
            gathering: None,
            closed: false,
        }
    }

    #[cfg(test)]
    pub fn has_everything(&self) -> bool {
        let state = self.terminal.state();
        matches!(state.history.next(self.sent, PIECE), Next::Current)
    }
    pub fn generation(&self) -> &str {
        &self.terminal.identity.generation
    }

    /// The next thing to tell this view. Cancel-safe: nothing is lost when it
    /// is dropped while waiting.
    pub async fn next(&mut self) -> Frame {
        loop {
            self.changes.borrow_and_update();
            if let Some(frame) = self.step() {
                return frame;
            }
            // The terminal holds the sender for as long as we hold it.
            let changed = async { self.changes.changed().await.unwrap_or(()) };
            match self.gathering {
                Some(ready) => tokio::select! {
                    () = tokio::time::sleep_until(ready) => {}
                    () = changed => {}
                },
                None => changed.await,
            }
        }
    }

    fn step(&mut self) -> Option<Frame> {
        if self.closed {
            return None;
        }
        let terminal = self.terminal.clone();
        let mut state = terminal.state();
        let writable = self.may_type(&state);
        if writable != self.writable {
            self.writable = writable;
            return Some(Frame::Control { writable });
        }
        if let Some(refused) = self.refused.pop_front() {
            return Some(refused);
        }
        if let Some(accepted) = self.accepted(&state) {
            return Some(accepted);
        }
        if self.row.is_none() {
            // The first thing a view needs is what it is looking at.
            return self.row(&terminal, &state);
        }
        if let Some(output) = self.output(&mut state) {
            return Some(output);
        }
        // That it has ended is only news after the last of its output.
        let has_more = self.sent.at != state.history.end();
        if !(has_more && matches!(state.phase, Phase::Ended(..)))
            && let Some(row) = self.row(&terminal, &state)
        {
            return Some(row);
        }
        self.closed = state.gone;
        state.gone.then_some(Frame::Closed)
    }

    fn may_type(&self, state: &State) -> bool {
        state.focus == Some(self.id)
            && state.keyboard == Keyboard::Person
            && matches!(state.phase, Phase::Running(_))
    }

    fn accepted(&mut self, state: &State) -> Option<Frame> {
        let Phase::Running(pty) = &state.phase else {
            // What was not read by the end never will be.
            self.typed.clear();
            return None;
        };
        let written = if self.typed.is_empty() { return None } else { pty.written() };
        let mut accepted = None;
        while let Some((_, sequence)) = self.typed.pop_front_if(|(end, _)| *end <= written) {
            accepted = Some(Frame::Accepted { sequence });
        }
        accepted
    }

    fn output(&mut self, state: &mut State) -> Option<Frame> {
        if self.restoring || self.sent.at - self.drawn >= WINDOW {
            return None;
        }
        let prompt = state.commands.predictable();
        let end = state.history.end();
        let since = self.last_output.map_or(PAUSE, |at| at.elapsed());
        if since >= PAUSE {
            self.at_once = AT_ONCE;
        }
        self.gathering = self.last_output.map(|at| at + GATHER).filter(|_| {
            let little = (1..PIECE as u64).contains(&end.saturating_sub(self.sent.at));
            little && self.at_once == 0 && since < GATHER
        });
        if self.gathering.is_some() {
            return None;
        }
        // What is still being drawn must not be mixed with a new start.
        let (data, size) = match state.history.next(self.sent, PIECE) {
            Next::Gone if self.drawn < self.sent.at => return None,
            Next::Gone => {
                let Snapshot { place, data, size } = state.history.snapshot();
                (self.sent, self.drawn, self.restoring) = (place, place.at, true);
                self.prompt = None;
                return Some(Frame::Snapshot { at: place.at, size, data });
            }
            // Only the prompt changed: it was typed at elsewhere, say.
            Next::Current if prompt != self.prompt => (Bytes::new(), state.history.size()),
            Next::Current => return None,
            Next::Size(size) => {
                self.sent.sizes += 1;
                (Bytes::new(), size)
            }
            Next::Output { data, size } => {
                self.last_output = Some(Instant::now());
                self.at_once = self.at_once.saturating_sub(1);
                (data, size)
            }
        };
        let at = self.sent.at;
        self.sent.at += data.len() as u64;
        self.prompt = prompt.filter(|_| self.sent.at == end);
        let commands = state.commands.starts(at, self.sent.at);
        Some(Frame::Output { at, size, commands, prompt: self.prompt, data })
    }

    fn row(&mut self, terminal: &Terminal, state: &State) -> Option<Frame> {
        let row = terminal.row(state);
        if self.row.as_ref() == Some(&row) {
            return None;
        }
        self.row = Some(row.clone());
        Some(Frame::Row { row: Box::new(row) })
    }

    /// Act on what the view said. An error means that it does not follow the
    /// protocol and should be disconnected.
    pub fn receive(&mut self, message: Message) -> Result<()> {
        let confused = || Error::invalid("The terminal view is out of step.").code("bad-message");
        match message {
            Message::Drawn { at } => {
                if at < self.drawn || at > self.sent.at {
                    return Err(confused());
                }
                (self.drawn, self.restoring) = (at, false);
            }
            Message::Input { sequence, data, binary } => {
                if sequence != self.sequence + 1 || data.is_empty() || data.len() > INPUT {
                    return Err(confused());
                }
                self.sequence = sequence;
                let bytes = if binary {
                    data.chars()
                        .map(u8::try_from)
                        .collect::<Result<Vec<u8>, _>>()
                        .map_err(|_| confused())?
                } else {
                    data.into_bytes()
                };
                self.type_in(sequence, &bytes);
            }
            Message::Resize { size } => {
                let size = Size::new(size.cols, size.rows).ok_or_else(confused)?;
                // One that just lost the focus may not know yet.
                if self.terminal.state().focus == Some(self.id) {
                    self.terminal.resize(size);
                }
            }
            Message::Focus => {
                self.terminal.state().focus = Some(self.id);
                self.terminal.changed();
            }
        }
        Ok(())
    }

    fn type_in(&mut self, sequence: u64, bytes: &[u8]) {
        let mut state = self.terminal.state();
        let typed = if self.may_type(&state) {
            self.terminal.type_into(&mut state, bytes)
        } else if state.keyboard == Keyboard::Agent {
            Err(Error::conflict("An agent has the keyboard. Take over to type.")
                .code("agent-typing"))
        } else {
            Err(Error::conflict("Another window has this terminal, or it has ended.")
                .code("not-writable"))
        };
        match typed {
            Ok(end) => self.typed.push_back((end, sequence)),
            Err(error) => self.refused.push_back(Frame::Refused {
                sequence,
                code: error.code_str().unwrap_or_default().to_owned(),
                message: error.message().to_owned(),
            }),
        }
    }
}

impl Drop for Viewer {
    fn drop(&mut self) {
        {
            let mut state = self.terminal.state();
            state.viewers.retain(|id| *id != self.id);
            if state.viewers.is_empty() {
                // Before a snapshot was drawn, this is beyond the end.
                state.read = state.read.max(self.drawn.min(state.history.end()));
            }
            if state.focus == Some(self.id) {
                // The one that came last is most likely in front.
                state.focus = state.viewers.last().copied();
            }
        }
        self.terminal.changed();
    }
}
