//! Starting a conversation.

use crate::{
    Inner,
    cli::{check_version, signed_out, start_error},
    known::Greeting,
    link::Link,
    live::{self, Live, Shared},
    locate::{Home, State},
    pump::Pump,
    tasks,
    words::notice,
};
use base::{Error, Millis, Result};
use harness::{Body, Conversation, Event, Events, Item, Launch, Mcp, NoticeKind, Saved, Tone};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::Arc, time::Duration};

/// The first start after an update can take long while it is being scanned.
const STARTING: Duration = Duration::from_secs(60);

impl Inner {
    pub async fn start(&self, launch: Launch, events: Events) -> Result<Arc<dyn Conversation>> {
        let program = self.cli.find(Some(&launch.cwd)).await?;
        let home = Home::of(&program.environment, &launch.cwd)?;
        let resume = match launch.saved.clone() {
            Some(saved) => self.resumable(saved, &home).await?,
            None => None,
        };
        let id = match &launch.saved {
            Some(saved) => saved.native_id.clone(),
            None => base::uuid(),
        };
        let mut child = program.conversation(&launch, resume.as_ref(), &id).spawn()?;
        let missing = || Error::internal("Claude Code started without its pipes.");
        let stdin = child.stdin.take().ok_or_else(missing)?;
        let stdout = child.stdout.take().ok_or_else(missing)?;

        let life = self.life.child();
        let mode = launch.permission_mode.clone().unwrap_or_else(|| "default".into());
        let state = live::State::new(launch.selection.clone(), mode);
        let shared = Arc::new(Shared::new(Link::new(stdin, &life), state));
        // Giving up on the start, by an error or by being dropped, ends it.
        let kill = shared.kill.clone().drop_guard();
        let greeting = initialize(&launch);
        self.known.started(&id, &shared);
        let pump = Pump::new(
            shared.clone(),
            self.known.clone(),
            home,
            events.clone(),
            id,
            // Without messages an id is announced once it has some.
            resume.is_some(),
            greeting.clone(),
        );
        self.life.spawn_graceful(pump.run(child, stdout, life));

        let ready = tokio::time::timeout(STARTING, self.greet(&launch, &shared, greeting, &events));
        ready.await.unwrap_or_else(|_| {
            Err(Error::timeout("Claude Code did not start in time.").code("agent-start"))
        })?;
        Ok(Arc::new(Live { shared, _kill: kill }))
    }

    /// The conversation to resume, or `None` for one that has an id and
    /// nothing else yet.
    async fn resumable(&self, saved: Saved, home: &Home) -> Result<Option<Saved>> {
        let state = State::of(&saved);
        if state.config != home.state().config {
            let folder = Home::of_saved(&saved, &*self.cli.environment().await)?.folder;
            return Err(Error::conflict(format!(
                "This conversation is saved in {}, but Claude Code now uses {}. Set \
                 CLAUDE_CONFIG_DIR back to continue it.",
                folder.display(),
                home.folder.display(),
            ))
            .code("config-folder-changed"));
        }
        if !state.empty {
            return Ok(Some(saved));
        }
        let home = home.clone();
        crate::blocking(move || {
            Ok(home.find(&saved.native_id, &saved.cwd).is_some().then_some(saved))
        })
        .await
    }

    async fn greet(
        &self,
        launch: &Launch,
        shared: &Arc<Shared>,
        greeting: Value,
        events: &Events,
    ) -> Result<()> {
        // Everything is written at once and answered in order, so that a
        // conversation is ready after one round trip.
        let fast = async {
            if launch.selection.fast {
                let settings = json!({ "fastMode": true });
                let request = json!({ "subtype": "apply_flag_settings", "settings": settings });
                shared.link.ask(request).await?;
            }
            Ok(())
        };
        let plan = async { if launch.plan { shared.set_plan(true).await } else { Ok(()) } };
        let tools = async {
            match &launch.mcp {
                Some(mcp) => connect(shared, mcp).await,
                None => Ok(None),
            }
        };
        let greeted = tokio::join!(shared.link.ask(greeting), fast, plan, tools);
        let (Ok(answer), Ok(()), Ok(()), Ok(missing_tools)) = greeted else {
            return Err(self.why_not(shared, greeted).await);
        };
        let greeting = answer
            .read::<Greeting>()
            .ok_or_else(|| start_error("It answered in a way this version does not know."))?;
        check_version(greeting.claude_code_version.as_deref())?;
        if greeting.is_signed_out() {
            return Err(signed_out());
        }

        let mut news = Vec::new();
        {
            let mut state = shared.state.lock();
            state.metered = greeting.is_metered();
            state.tasks.schedule(tasks::scheduled(&answer));
            // With a choice of ours this is known already.
            if let (None, false, Some(mode)) =
                (&launch.permission_mode, launch.plan, &greeting.current_permission_mode)
            {
                news.extend(state.permission(mode).map(Event::Settings));
            }
            if shared.ended.is_cancelled() {
                return Err(start_error(&state.last_words));
            }
            state.started = true;
        }
        news.extend(self.known.learn_models(greeting.models()).map(Event::Catalog));
        if let Some(reason) = missing_tools {
            let title = "Elevenex's tools are not available in this conversation";
            let body = notice(NoticeKind::Notification, Tone::Warning, title, &reason);
            let id = format!("tools:{}", base::uuid()).into();
            news.push(Event::Item(Arc::new(Item {
                id,
                at: Millis::now(),
                body: Body::Notice(body),
            })));
        }
        for event in news {
            events.send(event).await;
        }
        // The rest is read once somebody can listen.
        shared.nudge.notify_one();
        Ok(())
    }

    /// The most useful of the reasons a start failed.
    async fn why_not<A>(
        &self,
        shared: &Shared,
        (greeting, fast, plan, tools): (Result<A>, Result<()>, Result<()>, Result<Option<String>>),
    ) -> Error {
        let error = greeting.err().or(fast.err()).or(plan.err()).or(tools.err());
        let error = error.unwrap_or_else(|| start_error(""));
        if !error.has_code("agent-stopped") {
            return error;
        }
        // It ended. What it said is complete once its output is read.
        shared.ended.cancelled().await;
        start_error(&shared.state.lock().last_words)
    }
}

/// The first request. Repeating it is how the schedule is read again.
fn initialize(launch: &Launch) -> Value {
    let mut request = json!({
        "subtype": "initialize",
        // Each background task can be stopped on its own here, so stopping a
        // turn leaves them running.
        "perTaskStopAffordance": true,
        // Both would be extra requests to a model.
        "promptSuggestions": false,
        "agentProgressSummaries": false,
    });
    if let Some(instructions) = &launch.instructions {
        request["appendSystemPrompt"] = json!(instructions);
    }
    request
}

/// Add the engine's tools. Sent over the pipe, because the token would be
/// visible to every local program as an argument, to every command Claude Code
/// runs as a variable, and on disk as a file.
///
/// Returns why they are missing if they could not be reached. The conversation
/// is useful without them.
async fn connect(shared: &Shared, mcp: &Mcp) -> Result<Option<String>> {
    #[derive(Deserialize)]
    struct Answer {
        #[serde(default)]
        errors: BTreeMap<String, String>,
    }
    let server = json!({
        "type": "http",
        "url": mcp.url,
        "headers": { "Authorization": format!("Bearer {}", mcp.token) },
    });
    let request = json!({ "subtype": "mcp_set_servers", "servers": { "elevenex": server } });
    match shared.link.ask(request).await {
        Ok(answer) => {
            Ok(answer.read::<Answer>().and_then(|answer| answer.errors.into_values().next()))
        }
        Err(error) if error.has_code("agent-stopped") => Err(error),
        Err(error) => Ok(Some(error.message().to_owned())),
    }
}
