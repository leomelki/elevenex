//! Shared by the test programs. Each uses only part of it.
#![allow(dead_code)]

use base::{Life, Millis, SessionId};
use harness::{Body, Event, Image, Item, ItemId, Launch, Prompt, Selection};
use std::{path::Path, sync::Arc, time::Duration};

pub mod api;
pub mod fake;

pub const SOON: Duration = Duration::from_secs(30);

pub fn launch(cwd: &Path) -> Launch {
    Launch {
        session: SessionId::from_row(1),
        cwd: cwd.to_owned(),
        saved: None,
        selection: Selection::default(),
        permission_mode: None,
        plan: false,
        mcp: None,
        instructions: None,
        extra_dirs: vec![],
    }
}

pub fn prompt(text: &str) -> Prompt {
    Prompt { id: base::uuid().into(), text: text.into(), images: vec![] }
}

/// The conversation a listener would show after these events.
pub fn shown<'a>(events: impl IntoIterator<Item = &'a Event>) -> Vec<Item> {
    let mut items: Vec<Item> = Vec::new();
    for event in events {
        match event {
            Event::Item(item) => match items.iter_mut().find(|known| known.id == item.id) {
                Some(known) => *known = Item::clone(item),
                None => items.push(Item::clone(item)),
            },
            Event::Append { id, text: more } => {
                let item = items.iter_mut().find(|item| item.id == *id).expect("append to an item");
                match &mut item.body {
                    Body::Assistant { text, .. } | Body::Thinking { text } => text.push_str(more),
                    other => panic!("append to {other:?}"),
                }
            }
            Event::Remove { id } => {
                let count = items.len();
                items.retain(|item| item.id != *id);
                assert_eq!(items.len() + 1, count, "{id} was removed without being shown");
            }
            _ => {}
        }
    }
    items
}

/// Without what may differ between live and saved: when it was seen, and
/// where images are.
pub fn comparable(items: impl IntoIterator<Item = Item>) -> Vec<Item> {
    let mut items: Vec<Item> = items.into_iter().collect();
    for item in &mut items {
        item.at = Millis(0);
        let images = match &mut item.body {
            Body::User(message) => &mut message.images,
            Body::Result(result) => &mut result.images,
            _ => continue,
        };
        for (at, image) in images.iter_mut().enumerate() {
            if let Image::Inline { mime, .. } | Image::Saved { mime, .. } = image {
                *image = Image::Saved { mime: mime.clone(), index: at };
            }
        }
    }
    items
}

pub fn ids(items: &[Arc<Item>]) -> Vec<ItemId> {
    items.iter().map(|item| item.id.clone()).collect()
}
pub fn texts<'a>(items: impl IntoIterator<Item = &'a Item>) -> Vec<String> {
    let text = |item: &Item| match &item.body {
        Body::User(message) => format!("> {}", message.text),
        Body::Assistant { text, .. } | Body::Error { text } => text.clone(),
        Body::Thinking { text } => format!("({text})"),
        Body::Call(call) => format!("{}()", call.name),
        Body::Result(result) => format!("= {}", result.text),
        Body::Notice(notice) => format!("* {}", notice.title),
    };
    items.into_iter().map(text).collect()
}

/// Ends everything a test started, also when it fails.
pub fn life() -> (Life, tokio_util::sync::DropGuard) {
    let life = Life::new();
    let guard = life.end_on_drop();
    (life, guard)
}
