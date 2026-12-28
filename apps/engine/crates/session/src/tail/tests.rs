use super::*;
use base::Millis;
use harness::{Notice, NoticeKind, Phase, Tone, ToolResult};

fn item(id: &str, body: Body) -> Arc<Item> {
    Arc::new(Item { id: id.into(), at: Millis(0), body })
}
fn said(id: &str, text: &str) -> Arc<Item> {
    item(id, Body::Assistant { text: text.into(), phase: None, plan: false })
}
fn result(id: &str, text: &str) -> Arc<Item> {
    item(
        id,
        Body::Result(ToolResult {
            call_id: id.into(),
            text: text.into(),
            failed: false,
            images: vec![],
            execution: None,
            detail: None,
        }),
    )
}
fn notice(id: &str) -> Arc<Item> {
    item(
        id,
        Body::Notice(Notice {
            kind: NoticeKind::Retry,
            tone: Tone::Info,
            title: id.into(),
            detail: String::new(),
            inbound: None,
        }),
    )
}
fn history(items: &[Arc<Item>]) -> Timeline {
    Timeline { items: items.to_vec(), epoch: 1, revision: 1, bookmark: Box::new(()) }
}
fn tail(tail: &Tail) -> Vec<Entry> {
    match tail.read(None).0 {
        Read::Tail(entries) => entries,
        Read::Changes(_) => panic!("no cursor means the whole tail"),
    }
}
/// What a reader shows: `(id, text)` in order.
fn shown(saved: &Timeline, live: &[Entry]) -> Vec<(String, String)> {
    let index_of = |id: &str| saved.items.iter().position(|item| *item.id == *id);
    let spots = overlay(live, saved.items.len(), index_of);
    let mut rows = Vec::new();
    let text = |item: &Item| match &item.body {
        Body::Assistant { text, .. } => (item.id.to_string(), text.clone()),
        Body::Result(result) => (item.id.to_string(), result.text.clone()),
        _ => (item.id.to_string(), String::new()),
    };
    for at in 0..=saved.items.len() {
        let here = |spot| spots.iter().zip(live).filter(move |(s, _)| **s == spot);
        rows.extend(here(Spot::Before(at)).map(|(_, entry)| text(&entry.item)));
        if at < saved.items.len() {
            let live = here(Spot::Replaces(at)).map(|(_, entry)| &entry.item).next();
            rows.push(text(live.unwrap_or(&saved.items[at])));
        }
    }
    rows
}
fn ids(rows: &[(String, String)]) -> String {
    rows.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>().join(" ")
}

#[test]
fn a_reader_follows_changes_and_learns_when_it_fell_behind() {
    let live = Tail::default();
    live.item(said("a", ""));
    let (_, start) = live.read(None);
    for word in ["one ", "two ", "three"] {
        assert!(live.append(&"a".into(), word));
    }
    let (read, next) = live.read(Some(start));
    let Read::Changes(changes) = read else { panic!("{read:?}") };
    assert_eq!(changes, [Change::Append { id: "a".into(), text: "one two three".into() }]);
    assert!(matches!(live.read(Some(next)).0, Read::Changes(changes) if changes.is_empty()));
    assert_eq!(next.to_string().parse::<Cursor>().unwrap(), next);

    for n in 0..10_000 {
        live.item(result(&format!("r{n}"), "ok"));
        live.flush();
    }
    assert!(matches!(live.read(Some(next)).0, Read::Tail(entries) if entries.len() == 10_001));
    live.reset();
    assert!(matches!(live.read(Some(next)).0, Read::Tail(entries) if entries.is_empty()));
    assert!(!live.append(&"a".into(), "lost"));
}

#[test]
fn nothing_disappears_or_doubles_while_the_agent_saves_late() {
    let live = Tail::default();
    live.begin_turn();
    live.item(notice("start"));
    live.item(said("a", "Hel"));
    live.item(result("r", "output"));
    live.item(notice("mid"));
    live.item(said("b", "Done"));
    live.append(&"a".into(), "lo");
    live.end_turn();
    let whole = "start a r mid b";

    // Nothing saved, then half a sentence, then all but the notices.
    let release = |items: &[Arc<Item>], left: &str| {
        let (_, before) = live.read(None);
        let entries = tail(&live);
        let saved = history(items);
        live.release(&saved, before, false);
        // Correct for a reader that took the tail before it was released, and
        // for one that takes it now.
        for entries in [entries, tail(&live)] {
            let rows = shown(&saved, &entries);
            assert_eq!(ids(&rows), whole);
            assert!(rows.contains(&("a".into(), "Hello".into())), "{rows:?}");
        }
        let left_now: Vec<_> = tail(&live).iter().map(|e| e.item.id.to_string()).collect();
        assert_eq!(left_now.join(" "), left);
    };
    release(&[], whole);
    release(&[said("a", "Hel")], whole);
    release(&[said("a", "Hello"), result("r", "output")], "start mid b");
    release(&[said("a", "Hello"), result("r", "output"), said("b", "Done")], "start mid");
}

#[test]
fn an_item_stays_if_history_was_read_before_its_last_change() {
    let live = Tail::default();
    live.begin_turn();
    live.item(result("r", "1"));
    let (_, early) = live.read(None);
    live.item(result("r", "2"));
    live.end_turn();
    live.release(&history(&[result("r", "1")]), early, false);
    assert_eq!(tail(&live).len(), 1);
    let (_, late) = live.read(None);
    live.release(&history(&[result("r", "1")]), late, false);
    assert_eq!(tail(&live).len(), 0);
}

#[test]
fn a_running_turn_keeps_its_streams_and_releases_its_results() {
    let live = Tail::default();
    live.begin_turn();
    live.item(said("a", "thinking about it"));
    live.item(result("r", "big"));
    let saved = history(&[said("a", "thinking about it"), result("r", "big")]);
    let (_, now) = live.read(None);
    live.release(&saved, now, false);
    assert_eq!(tail(&live).iter().map(|e| &*e.item.id).collect::<Vec<_>>(), ["a"]);
    assert!(live.append(&"a".into(), "…"), "a stream can always continue");
}

#[test]
fn once_the_agent_is_gone_what_it_saved_is_final() {
    let live = Tail::default();
    live.begin_turn();
    live.item(result("r", "long output"));
    live.end_turn();
    let (_, now) = live.read(None);
    let saved = history(&[result("r", "long…")]);
    live.release(&saved, now, false);
    assert!(!live.is_empty());
    live.release(&saved, now, true);
    assert!(live.is_empty() && live.weight() == 0);
}

#[test]
fn later_items_follow_what_was_saved_before_the_agent_started() {
    let live = Tail::default();
    let old = history(&[said("old", "x")]);
    let (_, now) = live.read(None);
    live.release(&old, now, false);
    live.item(notice("n"));
    live.item(said("a", "y"));
    live.remove(&"n".into());
    assert_eq!(tail(&live)[0].anchor, Anchor::After("old".into()));
}

#[test]
fn prompt_links_survive_when_the_prompt_is_seen_before_the_item() {
    let live = Tail::default();
    live.prompt(&"prompt".into(), &"item".into());
    live.item(item("item", Body::User(Default::default())));
    assert_eq!(tail(&live)[0].prompt.as_deref(), Some("prompt"));
}

#[test]
fn a_stale_history_read_cannot_anchor_a_new_tail_after_an_edit() {
    let live = Tail::default();
    let before = live.flush();
    live.reset();
    live.release(&history(&[said("old", "x")]), before, false);
    live.item(notice("n"));
    assert_eq!(tail(&live)[0].anchor, Anchor::End);
}

#[test]
fn news_does_not_follow_an_old_item_that_is_reported_again() {
    let live = Tail::default();
    live.item(result("a", "1"));
    live.item(result("b", "2"));
    let saved = history(&[result("a", "1"), result("b", "2")]);
    let (_, now) = live.read(None);
    live.release(&saved, now, false);
    assert!(live.is_empty());

    live.item(result("a", "changed"));
    live.item(result("c", "3"));
    assert_eq!(ids(&shown(&saved, &tail(&live))), "a b c");
    // The old one leaves again, and the new one is not saved yet.
    let saved = history(&[result("a", "changed"), result("b", "2")]);
    let (_, now) = live.read(None);
    live.release(&saved, now, false);
    assert_eq!(tail(&live).len(), 1);
    assert_eq!(ids(&shown(&saved, &tail(&live))), "a b c");
}

#[test]
fn the_reply_is_the_last_thing_said_that_is_not_commentary() {
    let live = Tail::default();
    live.item(said("before", "earlier turn"));
    live.begin_turn();
    assert_eq!(live.reply(), None);
    let speak = |id: &str, text: &str, phase| {
        live.item(item(id, Body::Assistant { text: text.into(), phase, plan: false }));
    };
    speak("c", "Looking…", Some(Phase::Commentary));
    assert_eq!(live.reply().unwrap().1, "Looking…");
    speak("f", " The answer. ", Some(Phase::Final));
    speak("d", "Tidying up", Some(Phase::Commentary));
    assert_eq!(live.reply().unwrap(), ("f".into(), "The answer.".into()));
}
