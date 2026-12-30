//! Following a conversation.

use crate::{
    fake::{Call, exited, notice, result, said, shell},
    reader::{Reader, id, ids, list},
    world::{LIMIT, TASK, World, within},
};
use base::Topic;
use harness::{
    Body, Delivery, Event, Inbound, NoticeKind, Phase, Tone, ToolKind, Work, WorkKind, WorkStatus,
};
use serde_json::json;
use std::{sync::atomic::Ordering, time::Duration};

#[tokio::test]
async fn text_arrives_as_it_is_written_and_a_finished_turn_folds_for_the_next_reader() {
    let world = World::new().await;
    let id = world.session().await;
    let mut viewer = world.chat.watch(TASK, id, None, None).await.unwrap();
    let mut reader = Reader::default();
    reader.take(&mut viewer).await;
    assert_eq!((reader.rows.len(), reader.resets), (0, 1));

    world.sends(id, "Fix it").await;
    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    let first = talk.begins(&prompt).await;
    talk.calls("c1", ToolKind::Shell, shell("cargo test")).await;
    talk.item(exited("c1", "ok", 0)).await;
    let mut said = talk.says("").await;
    for word in ["It ", "works ", "now."] {
        talk.appends(&mut said, word).await;
        reader.sync(&mut viewer, &mut talk).await;
    }
    assert_eq!(reader.resets, 1, "everything arrived as news");
    assert_eq!(reader.state["phase"], "running");
    assert_eq!(reader.state["activePromptId"], *first.id);
    let call = reader.row("c1");
    assert_eq!(call["toolDetails"]["summary"], "cargo test");
    assert_eq!(call["receipt"]["toolDetails"]["meta"], "Exit 0");
    assert_eq!(reader.row(&said.id)["text"], "It works now.");

    talk.ends().await;
    reader.sync(&mut viewer, &mut talk).await;
    assert_eq!(reader.state["phase"], "idle");
    assert_eq!(reader.resets, 1, "a reader keeps the turn it watched as it was");
    reader.check(&world.chat.transcript(id).await.unwrap());

    let opened = world.open(id).await;
    let turn = &opened["items"][0]["completedTurn"];
    assert_eq!(ids(list(&opened["items"])), [&*first.id]);
    assert_eq!(turn["counts"], json!({ "run": 1 }));
    assert_eq!((&turn["total"], &turn["beforeReply"]), (&json!(2), &json!(2)));
    assert_eq!(turn["reply"][0]["text"], "It works now.");
    assert_eq!(turn["endId"], *said.id);
}

#[tokio::test]
async fn permission_changes_reach_every_reader_during_the_same_turn() {
    let world = World::new().await;
    let id = world.session().await;
    world.sends(id, "go").await;
    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    let first = talk.begins(&prompt).await;
    let mut one = world.chat.watch(TASK, id, None, None).await.unwrap();
    let mut two = world.chat.watch(TASK, id, None, None).await.unwrap();
    let (mut local, mut remote) = (Reader::default(), Reader::default());
    for (reader, viewer) in [(&mut local, &mut one), (&mut remote, &mut two)] {
        reader.until(viewer, |r| r.state["activePromptId"] == *first.id).await;
        assert_eq!(reader.state["permissionMode"], "auto");
    }
    for mode in ["ask", "auto"] {
        world.command(id, json!({"type":"permission-mode", "mode":mode})).await.unwrap();
        for (reader, viewer) in [(&mut local, &mut one), (&mut remote, &mut two)] {
            reader.until(viewer, |r| r.state["permissionMode"] == mode).await;
            assert_eq!(reader.state["activePromptId"], *first.id);
            assert_eq!(reader.state["phase"], "running");
            assert_eq!(reader.resets, 1);
        }
    }
    assert!(talk.calls.try_recv().is_err());
}

#[tokio::test]
async fn leaving_full_auto_warns_every_reader_only_until_the_codex_turn_ends() {
    let world = World::new().await;
    let id = world.session().await;
    world.sessions.choose_harness(id, "codex", None).await.unwrap();
    let set = async |mode: &str| {
        world.command(id, json!({"type":"permission-mode", "mode":mode})).await.unwrap();
    };
    set(harness::UNRESTRICTED).await;
    world.sends(id, "go").await;
    let mut talk = world.other.next().await;
    let prompt = talk.prompt().await;
    let first = talk.begins(&prompt).await;
    let mut viewer = world.chat.watch(TASK, id, None, None).await.unwrap();
    let mut reader = Reader::default();
    reader.until(&mut viewer, |r| r.state["activePromptId"] == *first.id).await;
    assert!(reader.state.get("fullAutoUntilTurnEnd").is_none());
    for mode in ["ask", harness::UNRESTRICTED, "auto"] {
        set(mode).await;
        reader.until(&mut viewer, |r| r.state["permissionMode"] == mode).await;
        assert_eq!(reader.state["fullAutoUntilTurnEnd"] == true, mode != harness::UNRESTRICTED);
        assert_eq!(reader.state["activePromptId"], *first.id);
        let reopened = world.open(id).await;
        assert_eq!(reader.state["fullAutoUntilTurnEnd"], reopened["state"]["fullAutoUntilTurnEnd"]);
    }
    assert!(talk.calls.try_recv().is_err());
    talk.ends().await;
    reader.until(&mut viewer, |r| r.state["phase"] == "idle").await;
    assert!(reader.state.get("fullAutoUntilTurnEnd").is_none());
    assert_eq!(reader.state["permissionMode"], "auto");
}

#[tokio::test]
async fn a_reader_that_comes_back_gets_what_it_missed_and_nothing_twice() {
    let world = World::new().await;
    let id = world.session().await;
    world.sends(id, "go").await;
    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    talk.begins(&prompt).await;
    let mut said = talk.says("one").await;
    let mut viewer = world.chat.watch(TASK, id, None, None).await.unwrap();
    let mut reader = Reader::default();
    reader.sync(&mut viewer, &mut talk).await;
    drop(viewer);

    talk.appends(&mut said, " two").await;
    talk.calls("c", ToolKind::Read, json!({ "file_path": "a.rs" })).await;
    let mut viewer = world.chat.watch(TASK, id, reader.cursor.as_deref(), None).await.unwrap();
    let mut reader = reader.back();
    reader.sync(&mut viewer, &mut talk).await;
    assert_eq!(reader.resets, 1);
    reader.check(&world.chat.transcript(id).await.unwrap());

    // Coming back when nothing happened confirms the state and no more.
    let rows = reader.rows.clone();
    drop(viewer);
    let mut viewer = world.chat.watch(TASK, id, reader.cursor.as_deref(), None).await.unwrap();
    let mut again = Reader { updates: 0, ..reader.clone().back() };
    again.take(&mut viewer).await;
    assert_eq!((again.resets, again.updates, &again.rows), (1, 1, &rows));

    // A cursor of another engine run is good for a new opening.
    let foreign = format!("{}:7:1", base::uuid());
    let mut viewer = world.chat.watch(TASK, id, Some(&foreign), None).await.unwrap();
    let mut other = Reader { cursor: Some(foreign), ..Reader::default() };
    other.take(&mut viewer).await;
    other.check(&world.chat.transcript(id).await.unwrap());
    assert!(world.chat.watch(TASK, id, Some("nonsense"), None).await.is_err());
}

#[tokio::test]
async fn a_future_cursor_resets_only_its_reader() {
    let world = World::new().await;
    let id = world.session().await;
    let first = world.chat.open(TASK, id, None).await.unwrap();
    let feed = first.cursor.split(':').next().unwrap();
    let future = format!("{feed}:10000:1");
    let mut invalid = world.chat.watch(TASK, id, Some(&future), None).await.unwrap();
    assert!(invalid.next().await.unwrap().page.reset);
    let mut current = world.chat.watch(TASK, id, Some(&first.cursor), None).await.unwrap();
    assert!(!current.next().await.unwrap().page.reset);
}

#[tokio::test]
async fn what_an_agent_withdraws_or_saves_elsewhere_restarts_its_readers() {
    let world = World::new().await;
    let id = world.session().await;
    world.sends(id, "go").await;
    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    let first = talk.begins(&prompt).await;
    let half = talk.says("Half an ans").await;
    let mut viewer = world.chat.watch(TASK, id, None, None).await.unwrap();
    let mut reader = Reader::default();
    reader.sync(&mut viewer, &mut talk).await;

    talk.emit(Event::Remove { id: half.id.clone() }).await;
    let whole = talk.says("A whole answer").await;
    reader.sync(&mut viewer, &mut talk).await;
    assert_eq!(reader.resets, 2);
    assert_eq!(ids(&reader.rows), [&*first.id, &*whole.id]);

    // Saved in another order than reported.
    let (a, b) = (talk.make(said("a", None)), talk.make(said("b", None)));
    talk.emit(Event::Item(a.clone())).await;
    talk.emit(Event::Item(b.clone())).await;
    reader.sync(&mut viewer, &mut talk).await;
    world.fake.save(&talk.native_id, &[first, whole, b, a]);
    talk.ends().await;
    reader.until(&mut viewer, |reader| reader.resets == 3).await;
    assert_eq!(reader.resets, 3);
    reader.check(&world.chat.transcript(id).await.unwrap());
    world.open(id).await;
}

#[tokio::test]
async fn an_edited_message_replaces_what_followed_for_everyone() {
    let world = World::new().await;
    let id = world.session().await;
    let mut viewer = world.chat.watch(TASK, id, None, None).await.unwrap();
    let mut reader = Reader::default();
    world.sends(id, "first").await;
    let mut talk = world.fake.next().await;
    let mut saved = Vec::new();
    for text in ["first", "second"] {
        if text == "second" {
            world.sends(id, text).await;
        }
        let prompt = talk.prompt().await;
        saved.push(talk.begins(&prompt).await);
        saved.push(talk.says("answer").await);
        world.fake.save(&talk.native_id, &saved);
        talk.ends().await;
        world.idle(id).await;
    }
    reader.sync(&mut viewer, &mut talk).await;
    let history = reader.state["historyRewrite"].clone();
    let second = saved[2].id.to_string();
    let edit = within(world.chat.prompt_edit(TASK, id, second.clone())).await;
    assert_eq!((&edit["text"], &edit["laterPrompts"]), (&json!("second"), &json!(0)));
    let action = |revision: &serde_json::Value, text: &str| json!({ "type": "edit-prompt", "itemId": second, "revision": revision, "text": text });
    let stale = world.command(id, action(&json!("0"), "other")).await.unwrap_err();
    assert!(stale.has_code("content-changed"));
    assert!(world.command(id, action(&edit["revision"], "second")).await.is_err());
    world.command(id, action(&edit["revision"], "better")).await.unwrap();

    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    assert_eq!(prompt.text, "better");
    talk.begins(&prompt).await;
    reader.until(&mut viewer, |reader| reader.rows.len() == 3).await;
    assert_ne!(reader.state["historyRewrite"], history);
    reader.check(&world.chat.transcript(id).await.unwrap());
    let texts: Vec<_> = reader.rows.iter().map(|row| row["text"].as_str().unwrap()).collect();
    assert_eq!(texts, ["first", "answer", "better"]);
}

#[tokio::test]
async fn files_changed_by_a_turn_are_told_to_those_who_watched_and_those_who_come() {
    let world = World::new().await;
    let session = world.session().await;
    world.sends(session, "go").await;
    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    let first = talk.begins(&prompt).await;
    for (call, path) in [("e", "/checkout/a.rs"), ("n", "/notes.md")] {
        talk.calls(call, ToolKind::Edit, json!({ "file_path": path })).await;
        talk.returns(call, "done").await;
    }
    talk.says("Edited.").await;
    let mut viewer = world.chat.watch(TASK, session, None, None).await.unwrap();
    let mut watched = Reader::default();
    watched.sync(&mut viewer, &mut talk).await;
    assert_eq!(watched.row("e:result")["changes"]["files"][0]["path"], "a.rs");
    let paths = |changes: &serde_json::Value| -> Vec<String> {
        let files = list(&changes["files"]).iter();
        files.map(|file| file["path"].as_str().unwrap().to_owned()).collect()
    };
    talk.ends().await;
    world.idle(session).await;
    let mut late_viewer = world.chat.watch(TASK, session, None, None).await.unwrap();
    let mut late = Reader::default();
    late.sync(&mut late_viewer, &mut talk).await;
    // Nothing was compared yet, so the row and the page have what was reported.
    let turn = format!("history-{}", first.id);
    let page = || world.chat.changes(TASK, session, turn.clone(), Default::default());
    assert_eq!(paths(&late.rows[0]["completedTurn"]["changes"]), ["a.rs", "/notes.md"]);
    assert_eq!(paths(&within(page()).await), ["a.rs", "/notes.md"]);

    world.changes.compared(session, &first.id, "net.rs");
    world.bus.publish(Topic::History(session));
    watched.until(&mut viewer, |reader| reader.rows.len() == 7).await;
    late.until(&mut late_viewer, |reader| reader.resets == 2).await;
    assert_eq!(watched.resets, 1);
    let marker = watched.rows.last().unwrap();
    assert_eq!(id(marker), format!("changes:{}", first.id));
    // What lies outside the checkout is not seen by comparing it.
    assert_eq!(paths(&marker["changes"]), ["net.rs", "/notes.md"]);
    assert_eq!(late.resets, 2, "a folded turn can only be sent again");
    assert_eq!(paths(&late.rows[0]["completedTurn"]["changes"]), ["net.rs", "/notes.md"]);
    let truth = world.chat.transcript(session).await.unwrap();
    watched.check(&truth);
    late.check(&truth);

    // That row is a place to read on from as well.
    let after = within(world.chat.after(TASK, session, id(marker))).await;
    assert!(list(&after["items"]).is_empty());
    let page = within(page()).await;
    assert_eq!((&page["turnId"], &page["total"]), (&json!(turn), &json!(1)));
}

#[tokio::test]
async fn a_turn_the_agent_begins_by_itself_goes_on_with_the_last_exchange() {
    let world = World::new().await;
    let id = world.session().await;
    world.sends(id, "go").await;
    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    let first = talk.begins(&prompt).await;
    talk.calls("c", ToolKind::Shell, shell("build &")).await;
    talk.returns("c", "started").await;
    talk.says("Started it.").await;
    talk.ends().await;
    world.idle(id).await;
    let mut viewer = world.chat.watch(TASK, id, None, None).await.unwrap();
    let mut reader = Reader::default();
    reader.sync(&mut viewer, &mut talk).await;
    assert!(reader.rows[0].get("completedTurn").is_some());

    talk.emit(Event::TurnStarted { prompt: None }).await;
    talk.item(notice(NoticeKind::Background, Tone::Success, "Build finished")).await;
    talk.says("It is built.").await;
    reader.sync(&mut viewer, &mut talk).await;
    assert_eq!(reader.state["activePromptId"], *first.id);
    assert_eq!(reader.state["work"]["recent"][0]["title"], "Build finished");
    assert_eq!(reader.rows.len(), 6, "the exchange is open again");
    talk.ends().await;
    reader.sync(&mut viewer, &mut talk).await;
    reader.check(&world.chat.transcript(id).await.unwrap());
    let turn = world.open(id).await["items"][0]["completedTurn"].take();
    assert_eq!((&turn["events"], &turn["reply"][0]["text"]), (&json!(1), &json!("It is built.")));
}

/// Only a running agent says what it runs with.
#[tokio::test]
async fn an_agent_that_ended_still_shows_its_model() {
    let world = World::new().await;
    let id = world.session().await;
    world.sends(id, "go").await;
    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    talk.begins(&prompt).await;
    let mut viewer = world.chat.watch(TASK, id, None, None).await.unwrap();
    let mut reader = Reader::default();
    let kind = WorkKind::Agent {
        agent_id: "agent-1".into(),
        name: None,
        role: None,
        model: Some("small".into()),
        effort: None,
        context: None,
    };
    let work = Work {
        id: "a".into(),
        kind,
        title: "Look around".into(),
        detail: String::new(),
        status: WorkStatus::Running,
        started_at: None,
        background: true,
        can_stop: false,
        can_background: false,
        call_id: None,
        tokens: None,
        tool_uses: None,
    };
    talk.emit(Event::Work(vec![work])).await;
    reader.sync(&mut viewer, &mut talk).await;
    assert_eq!(reader.state["work"]["running"][0]["model"], "small");
    talk.emit(Event::Work(vec![])).await;
    reader.sync(&mut viewer, &mut talk).await;
    let Body::Notice(mut ended) = notice(NoticeKind::Agent, Tone::Success, "It is done") else {
        panic!()
    };
    let delivery = Delivery::Completed;
    let agent_id = Some("agent-1".into());
    ended.inbound = Some(Inbound { name: None, agent_id, delivery, withheld: false });
    talk.item(Body::Notice(ended)).await;
    reader.sync(&mut viewer, &mut talk).await;
    let recent = &reader.state["work"]["recent"][0];
    assert_eq!((&recent["agentStatus"], &recent["model"]), (&json!("completed"), &json!("small")));
}

#[tokio::test]
async fn a_long_answer_streams_to_the_limit_and_then_grows_in_steps() {
    let world = World::new().await;
    let id = world.session().await;
    world.sends(id, "go").await;
    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    talk.begins(&prompt).await;
    let mut said = talk.says("😀").await;
    let mut viewer = world.chat.watch(TASK, id, None, None).await.unwrap();
    let mut reader = Reader::default();
    for step in 0..90 {
        talk.appends(&mut said, &"abcdefghi\n".repeat(100)).await;
        if step % 7 == 0 {
            reader.sync(&mut viewer, &mut talk).await;
        }
    }
    talk.calls("next", ToolKind::Read, json!({})).await;
    reader.sync(&mut viewer, &mut talk).await;
    assert_eq!(reader.resets, 1);
    let row = reader.row(&said.id);
    let source = &row["textSource"];
    assert_eq!(source["total"], 90_002);
    reader.check(&world.chat.transcript(id).await.unwrap());

    let mut text = row["text"].as_str().unwrap().to_owned();
    loop {
        let read = chat::ContentRead {
            item: said.id.to_string(),
            part: chat::Part::Text,
            offset: base::utf16_len(&text),
            source: Some(chat::TextSource {
                revision: source["revision"].as_str().unwrap().into(),
                total: 90_002,
            }),
        };
        let page = world.chat.content(TASK, id, read).await.unwrap();
        text.push_str(&page.text);
        if page.next_offset.is_none() {
            break;
        }
    }
    assert!(matches!(&said.body, Body::Assistant { text: whole, .. } if *whole == text));
}

#[tokio::test]
async fn a_message_added_by_a_person_opens_an_exchange_within_the_turn() {
    let world = World::new().await;
    let id = world.session().await;
    world.sends(id, "go").await;
    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    talk.begins(&prompt).await;
    talk.calls("c", ToolKind::Shell, shell("sleep 1")).await;
    world.sends(id, "also this").await;
    let more = talk.prompt().await;
    let second = talk.shows(&more, true).await;
    talk.returns("c", "done").await;
    let mark = talk.mark().await;
    let state = world.until(id, |state| state["context"]["tokens"] == mark).await;
    assert_eq!((&state["phase"], &state["activePromptId"]), (&json!("running"), &json!(second.id)));
    let opened = world.open(id).await;
    assert_eq!(list(&opened["items"]).len(), 4, "nothing of a running turn is folded");
    talk.says("Both done.").await;
    talk.ends().await;
    world.idle(id).await;
    let opened = world.open(id).await;
    let rows = list(&opened["items"]);
    assert_eq!(rows.last().unwrap()["completedTurn"]["reply"][0]["text"], "Both done.");
}

#[tokio::test]
async fn nobody_waits_for_a_slow_reader_and_it_catches_up_in_one_step() {
    let world = World::new().await;
    let id = world.session().await;
    world.sends(id, "go").await;
    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    talk.begins(&prompt).await;
    let mut said = talk.says("x").await;
    let mut viewer = world.chat.watch(TASK, id, None, None).await.unwrap();
    let mut reader = Reader::default();
    reader.sync(&mut viewer, &mut talk).await;
    let before = reader.updates;
    for _ in 0..3_000 {
        talk.appends(&mut said, "word ").await;
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    reader.sync(&mut viewer, &mut talk).await;
    assert!(reader.updates - before <= 3, "{} updates", reader.updates - before);
    for n in 0..200 {
        talk.calls(&format!("c{n}"), ToolKind::Read, json!({ "file_path": n })).await;
        talk.returns(&format!("c{n}"), "ok").await;
    }
    reader.sync(&mut viewer, &mut talk).await;
    assert!(reader.resets >= 2, "so much is quicker to send as a page");
    let truth = world.chat.transcript(id).await.unwrap();
    reader.check(&truth);

    // The rest of the long turn is there page by page.
    let mut rows = reader.rows.clone();
    let mut before = reader.before.clone();
    while let Some(edge) = before.as_str() {
        let page = within(world.chat.before(TASK, id, edge)).await;
        rows.splice(0..0, list(&page["items"]).iter().cloned());
        before = page["before"].clone();
    }
    Reader { rows, before, ..reader }.check(&truth);
}

#[tokio::test]
async fn an_archived_conversation_can_be_read_but_not_followed() {
    let world = World::new().await;
    let id = world.session().await;
    world.sends(id, "go").await;
    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    let mut saved = vec![talk.begins(&prompt).await];
    saved.push(talk.says("Bye.").await);
    world.fake.save(&talk.native_id, &saved);
    talk.ends().await;
    world.idle(id).await;
    let mut viewer = world.chat.watch(TASK, id, None, None).await.unwrap();
    Reader::default().take(&mut viewer).await;
    world
        .sessions
        .archive(id, session::Consent::default(), session::ArchivedBy::Person)
        .await
        .unwrap();
    let ended = async {
        loop {
            if let Err(error) = viewer.next().await {
                return error;
            }
        }
    };
    let error = tokio::time::timeout(LIMIT, ended).await.unwrap();
    assert!(error.has_code("archived") || error.has_code("session-gone"), "{error:?}");
    let error = world.chat.watch(TASK, id, None, None).await.err().unwrap();
    assert!(error.has_code("archived"));
    let opened = world.open(id).await;
    assert_eq!(list(&opened["items"]).len(), 2);
    let elsewhere = world.chat.open(base::TaskId::from_row(2), id, None).await;
    assert!(elsewhere.unwrap_err().has_code("no-session"));
}

#[tokio::test]
async fn a_conversation_is_let_go_soon_after_its_last_reader() {
    let limits = chat::Limits { linger: Duration::from_millis(80), ..Default::default() };
    let world = World::with(limits).await;
    let id = world.session().await;
    let viewer = world.chat.watch(TASK, id, None, None).await.unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(world.chat.held().contains_key(&id));
    drop(viewer);
    world.open(id).await;
    assert!(world.chat.held().contains_key(&id), "it stays for whoever comes back");
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(world.chat.held().is_empty());
    world.open(id).await;
}

#[tokio::test]
async fn work_done_in_a_terminal_shows_when_the_conversation_is_opened() {
    let world = World::new().await;
    let id = world.session().await;
    world.sends(id, "go").await;
    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    let mut saved = vec![talk.begins(&prompt).await];
    saved.push(talk.item(said("Done.", Some(Phase::Final))).await);
    world.fake.save(&talk.native_id, &saved);
    talk.ends().await;
    world.idle(id).await;
    let elsewhere = [
        talk.make(Body::User(harness::UserMessage { text: "More".into(), ..Default::default() })),
        talk.make(said("There is more.", None)),
    ];
    world.fake.save(&talk.native_id, &elsewhere);
    let opened = world.open(id).await;
    assert_eq!(list(&opened["items"]).len(), 4);
    assert_eq!(opened["items"][3]["text"], "There is more.");
}

#[tokio::test]
async fn output_of_a_running_command_updates_both_of_its_rows() {
    let world = World::new().await;
    let id = world.session().await;
    world.sends(id, "go").await;
    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    talk.begins(&prompt).await;
    talk.calls("c", ToolKind::Shell, shell("make")).await;
    let mut viewer = world.chat.watch(TASK, id, None, None).await.unwrap();
    let mut reader = Reader::default();
    reader.sync(&mut viewer, &mut talk).await;
    assert!(reader.row("c").get("receipt").is_none());
    talk.item(result("c", "half")).await;
    reader.sync(&mut viewer, &mut talk).await;
    let half = reader.row("c")["receipt"].clone();
    talk.item(exited("c", "half and more", 2)).await;
    reader.sync(&mut viewer, &mut talk).await;
    assert_eq!(reader.resets, 1);
    let whole = &reader.row("c")["receipt"];
    assert_ne!(half["toolDetails"]["revision"], whole["toolDetails"]["revision"]);
    assert_eq!((&whole["error"], &whole["toolDetails"]["meta"]), (&json!(true), &json!("Exit 2")));
    assert_eq!(reader.row("c:result")["invocation"]["toolDetails"]["summary"], "make");
    let world_call = world.command(id, json!({ "type": "stop" }));
    let (_, call) = tokio::join!(world_call, async {
        let call = talk.call().await;
        talk.emit(Event::TurnEnded { outcome: harness::Outcome::Interrupted }).await;
        call
    });
    assert!(matches!(call, Call::Interrupt));
}

#[tokio::test]
async fn many_who_open_at_once_share_the_reading() {
    let world = World::new().await;
    let id = world.session().await;
    world.sends(id, "go").await;
    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    let mut saved = vec![talk.begins(&prompt).await];
    saved.push(talk.says("Hi").await);
    world.fake.save(&talk.native_id, &saved);
    talk.ends().await;
    world.idle(id).await;
    *world.fake.slow.lock() = Duration::from_millis(50);
    let before = world.fake.reads.load(Ordering::SeqCst);
    let opens = (0..40).map(|_| {
        let chat = world.chat.clone();
        tokio::spawn(async move { chat.open(TASK, id, None).await.unwrap().items.len() })
    });
    for open in opens.collect::<Vec<_>>() {
        assert_eq!(open.await.unwrap(), 2);
    }
    let reads = world.fake.reads.load(Ordering::SeqCst) - before;
    assert!((1..=3).contains(&reads), "{reads} reads");
}

#[tokio::test]
async fn history_that_cannot_be_read_is_an_error_and_not_an_empty_page() {
    let limits = chat::Limits { linger: Duration::ZERO, ..Default::default() };
    let world = World::with(limits).await;
    let id = world.session().await;
    world.sends(id, "go").await;
    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    talk.begins(&prompt).await;
    let mut said = talk.says("Hi").await;
    let mut viewer = world.chat.watch(TASK, id, None, None).await.unwrap();
    let mut reader = Reader::default();
    reader.sync(&mut viewer, &mut talk).await;
    // Whoever follows already does not need it.
    *world.fake.broken.lock() = Some("The disk is gone.");
    talk.appends(&mut said, " there").await;
    talk.ends().await;
    reader.sync(&mut viewer, &mut talk).await;
    assert_eq!((reader.resets, &reader.row(&said.id)["text"]), (1, &json!("Hi there")));
    // Explicit reads still need a fresh answer while this viewer keeps the feed alive.
    let error = world.chat.open(TASK, id, None).await.unwrap_err();
    assert_eq!(error.message(), "The disk is gone.");
    drop(viewer);
    while !world.chat.held().is_empty() {
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    let error = world.chat.open(TASK, id, None).await.unwrap_err();
    assert_eq!(error.message(), "The disk is gone.");
    *world.fake.broken.lock() = None;
    assert_eq!(list(&world.open(id).await["items"]).len(), 2);
}

#[tokio::test]
async fn large_conversations_that_nobody_reads_make_room() {
    let limits = chat::Limits { idle_history: 3 << 20, ..Default::default() };
    let world = World::with(limits).await;
    let mut ids = Vec::new();
    for _ in 0..4 {
        let id = world.session().await;
        world.sends(id, "go").await;
        let mut talk = world.fake.next().await;
        let prompt = talk.prompt().await;
        let mut saved = vec![talk.begins(&prompt).await];
        saved.push(talk.make(said(&"x".repeat(2 << 20), None)));
        world.fake.save(&talk.native_id, &saved);
        talk.ends().await;
        world.idle(id).await;
        world.open(id).await;
        ids.push(id);
    }
    let kept = world.chat.watch(TASK, ids[0], None, None).await.unwrap();
    world.open(ids[1]).await;
    world.open(world.session().await).await;
    let small = async {
        while world.chat.held().values().sum::<usize>() > 5 << 20 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    };
    tokio::time::timeout(LIMIT, small).await.expect("the oldest are let go");
    assert!(world.chat.held().contains_key(&ids[0]), "never one that is being read");
    drop(kept);
}

#[tokio::test]
async fn readers_learn_that_the_engine_stops() {
    let world = World::new().await;
    let id = world.session().await;
    let mut viewer = world.chat.watch(TASK, id, None, None).await.unwrap();
    Reader::default().take(&mut viewer).await;
    let (ended, closed) = tokio::join!(viewer.next(), world.life.close(LIMIT));
    assert!(ended.is_err() && closed);
    tokio::time::timeout(LIMIT, async {
        while !world.chat.held().is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("shutdown releases the feed even with a viewer alive");
}
