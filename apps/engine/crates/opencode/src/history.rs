//! Saved history, read through the server.
//!
//! The server only pages backwards, from the newest message. That suits an
//! incremental read: walk back until a message is met that is complete and as
//! we remember it. Everything before it is as we remember it too, because the
//! servers only ever change a session at its end.

use crate::{
    http::Failure,
    hub::Lease,
    items::{self, View},
    model::*,
};
use base::{Error, Kind, Millis, Result};
use harness::{AgentPage, ContextUsage, Item, Timeline, WorkStatus};
use std::sync::Arc;

/// The most messages in one reply. Fewer when they turn out to be large.
const PAGE: usize = 100;
/// Usually enough to reach what is known already.
const FIRST_LOOK: usize = 10;
const AGENT_PAGE: usize = 60;
/// V2 puts this line in front of an agent's assignment.
const PREAMBLE: &str = "You are a subagent spawned by another session.\n";

pub async fn session(wire: &dyn Wire, id: &str) -> Result<Session> {
    wire.session(id).await.map_err(|failure| {
        if failure.is_missing() {
            return Error::not_found("OpenCode no longer has this conversation.")
                .code("missing-conversation");
        }
        failure.into()
    })
}

/// A page, with as many of `limit` messages as fit in one reply.
async fn page(wire: &dyn Wire, id: &str, before: Option<&str>, limit: usize) -> Result<Page> {
    let mut limit = limit;
    loop {
        match wire.page(id, before, limit).await {
            Ok(page) => return Ok(page),
            Err(Failure::Lost(error)) if error.has_code("reply-too-large") && limit > 1 => {
                limit /= 4;
                limit = limit.max(1);
            }
            Err(failure) => return Err(failure.into()),
        }
    }
}

/// The messages after `edge`, or all of them.
pub async fn since(wire: &dyn Wire, id: &str, edge: Option<&(Id, Millis)>) -> Result<Vec<Message>> {
    let mut found = Vec::new();
    let mut before = None;
    loop {
        let page = page(wire, id, before.as_deref(), PAGE / 2).await?;
        // Newest first while collecting.
        for (_, message) in page.messages.into_iter().rev() {
            if edge.is_some_and(|(id, at)| message.id == *id || message.at < *at) {
                found.reverse();
                return Ok(found);
            }
            found.push(message);
        }
        before = page.before;
        if before.is_none() {
            found.reverse();
            return Ok(found);
        }
    }
}

/// What [`Timeline::bookmark`] holds.
struct Bookmark {
    entries: Vec<Entry>,
}
#[derive(Clone)]
struct Entry {
    id: Id,
    print: u64,
    /// A complete reply. Nothing before it changes any more.
    settled: bool,
    items: usize,
}

pub async fn timeline(
    lease: &Lease,
    id: &str,
    previous: Option<Arc<Timeline>>,
) -> Result<Arc<Timeline>> {
    let wire = lease.wire();
    let servers = lease.tool_servers().await?;
    let undone_from = session(wire, id).await?.undone_from;
    let known = previous
        .as_ref()
        .and_then(|timeline| Some((timeline, timeline.bookmark.downcast_ref::<Bookmark>()?)));

    // Newest first until reversed below.
    let mut fresh: Vec<(u64, Message)> = Vec::new();
    let mut anchor = None;
    let mut before: Option<String> = None;
    let mut limit = if known.is_some() { FIRST_LOOK } else { PAGE };
    'pages: loop {
        let page = page(wire, id, before.as_deref(), limit).await?;
        for (print, message) in page.messages.into_iter().rev() {
            let place = known.and_then(|(_, bookmark)| {
                bookmark.entries.iter().rposition(|entry| entry.id == message.id)
            });
            let same = known.zip(place).is_some_and(|((_, bookmark), place)| {
                bookmark.entries[place].settled && bookmark.entries[place].print == print
            });
            fresh.push((print, message));
            if same {
                anchor = place;
                break 'pages;
            }
        }
        before = page.before;
        limit = (limit * 4).min(PAGE);
        if before.is_none() {
            break;
        }
    }
    fresh.reverse();

    let flags = items::steered(fresh.iter().map(|(_, message)| message));
    let mut entries = Vec::new();
    let mut all: Vec<Arc<Item>> = Vec::new();
    if let (Some((timeline, bookmark)), Some(anchor)) = (known, anchor) {
        entries.extend_from_slice(&bookmark.entries[..=anchor]);
        let kept = entries.iter().map(|entry| entry.items).sum();
        all.extend(timeline.items.iter().take(kept).cloned());
    }
    // The anchor itself was read only to give what follows its context.
    let skip = usize::from(anchor.is_some());
    for ((print, message), steered) in fresh.into_iter().zip(flags).skip(skip) {
        let view = View { servers: &servers, live: false, steered };
        let items = items::items(&message, view);
        let settled = matches!(&message.role, Role::Assistant(step) if step.end.is_some());
        entries.push(Entry { id: message.id, print, settled, items: items.len() });
        all.extend(items.into_iter().map(Arc::new));
    }
    if let Some(from) = undone_from
        && let Some(at) = entries.iter().position(|entry| entry.id == from)
    {
        entries.truncate(at);
        all.truncate(entries.iter().map(|entry| entry.items).sum());
    }

    let bookmark = Box::new(Bookmark { entries });
    let Some((old, _)) = known else {
        return Ok(Arc::new(Timeline { items: all, epoch: 0, revision: 0, bookmark }));
    };
    // Items that did not change keep their identity, and with it their memory.
    for (new, old) in all.iter_mut().zip(&old.items) {
        if !Arc::ptr_eq(new, old) && **new == **old {
            *new = old.clone();
        }
    }
    let same_place = all.iter().zip(&old.items).all(|(new, old)| new.id == old.id);
    let extended = all.len() >= old.items.len() && same_place;
    let same = all.len() == old.items.len()
        && all.iter().zip(&old.items).all(|(new, old)| Arc::ptr_eq(new, old));
    Ok(Arc::new(Timeline {
        items: all,
        epoch: old.epoch + u64::from(!extended),
        revision: old.revision + u64::from(!same),
        bookmark,
    }))
}

/// Agents can start agents, so the conversation may be further up.
async fn descends_from(wire: &dyn Wire, agent: &Session, root: &str) -> Result<bool> {
    let mut parent = agent.parent.clone();
    for _ in 0..16 {
        match parent {
            None => return Ok(false),
            Some(id) if *id == *root => return Ok(true),
            Some(id) => parent = session(wire, &id).await?.parent,
        }
    }
    Ok(false)
}

/// A page of the transcript of one of a conversation's agents.
pub async fn agent(
    lease: &Lease,
    root: &str,
    agent_id: Arc<str>,
    before: Option<String>,
) -> Result<AgentPage> {
    let wire = lease.wire();
    let foreign = || {
        Error::not_found("This agent does not belong to the conversation.").code("unknown-agent")
    };
    let agent = wire
        .session(&agent_id)
        .await
        .map_err(|failure| if failure.is_missing() { foreign() } else { failure.into() })?;
    if !descends_from(wire, &agent, root).await? {
        return Err(foreign());
    }

    let (page, newest, opening, active) = tokio::try_join!(
        page(wire, &agent_id, before.as_deref(), AGENT_PAGE),
        page(wire, &agent_id, None, 2),
        async { Ok(wire.opening(&agent).await?) },
        async { Ok(wire.active(&agent.directory).await?) },
    )?;
    let last_step = newest.messages.iter().rev().find_map(|(_, message)| match &message.role {
        Role::Assistant(step) => Some(step),
        _ => None,
    });
    let broke = newest.messages.iter().rev().find_map(|(_, message)| {
        let ended = message.parts.iter().find_map(|part| match &part.kind {
            PartKind::Ended(broke) => broke.as_ref(),
            _ => None,
        });
        ended.or(match &message.role {
            Role::Assistant(step) => step.end.as_ref()?.broke.as_ref(),
            _ => None,
        })
    });
    let status = match (active.contains(&agent_id), broke) {
        (true, _) => WorkStatus::Running,
        (_, Some(Broke::Stopped)) => WorkStatus::Interrupted,
        (_, Some(Broke::Failed(_))) => WorkStatus::Error,
        _ if last_step.is_some() => WorkStatus::Completed,
        // It ended without a word, or never began. Nobody can tell.
        _ => WorkStatus::Unavailable,
    };
    let mut context = None;
    if let Some(step) = last_step
        && let Some(end) = step.end.as_ref().filter(|end| end.tokens > 0)
    {
        let limit = lease.models().await?.limits.get(&step.model).copied();
        context = limit.map(|limit| ContextUsage { tokens: end.tokens, limit });
    }
    let prompt = opening.as_ref().map(|opening| {
        let texts = opening.parts.iter().filter_map(|part| match &part.kind {
            PartKind::Text(text) => Some(text.as_str()),
            _ => None,
        });
        let text = texts.collect::<Vec<_>>().join("\n");
        text.strip_prefix(PREAMBLE).map(str::to_owned).unwrap_or(text)
    });

    let servers = lease.tool_servers().await?;
    let flags = items::steered(page.messages.iter().map(|(_, message)| message));
    let items = page
        .messages
        .iter()
        .zip(flags)
        // The assignment is shown on its own.
        .filter(|((_, message), _)| opening.as_ref().is_none_or(|open| open.id != message.id))
        .flat_map(|((_, message), steered)| {
            items::items(message, View { servers: &servers, live: false, steered })
        })
        .map(Arc::new)
        .collect();
    // V1 appends the agent's name to the title.
    let title = agent.title.split(" (@").next().unwrap_or_default().to_owned();
    Ok(AgentPage {
        agent_id,
        title,
        name: None,
        role: agent.agent,
        status,
        prompt: prompt.unwrap_or_default(),
        model: last_step.map(|step| step.model.clone()),
        context,
        items,
        before: page.before,
        starting: last_step.is_none() && status == WorkStatus::Running,
        partial: false,
        reported: None,
    })
}

/// The bytes of a saved picture.
pub async fn picture(wire: &dyn Wire, id: &str, item: &str, index: usize) -> Result<Vec<u8>> {
    use base64::Engine as _;
    let missing = || Error::not_found("This image is no longer in the conversation.");
    let message = wire
        .message(id, items::message_of(item))
        .await
        .map_err(|failure| if failure.is_missing() { missing() } else { failure.into() })?;
    let pictures = items::pictures(&message, item);
    let picture = pictures.get(index).ok_or_else(missing)?;
    base64::engine::general_purpose::STANDARD
        .decode(picture.data.as_bytes())
        .map_err(|error| Error::new(Kind::Internal, "The image is damaged.").source_error(error))
}
