//! One run, from the first process to the last.

use crate::{
    apps::Inner,
    journal::{Now, Record, State},
    launch::{Launch, What, find, folder},
    output::Output,
    problem::Problem,
    screen::{News, Screen},
    system::{Program, System},
    wire::{Heard, hear},
};
use base::{Context, Error, Kind, Millis, Result, SessionId, TaskId};
use parking_lot::Mutex;
use proc::{Child, Spec};
use std::{path::Path, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, BufReader},
    process::ChildStdout,
    sync::watch,
};
use tokio_util::sync::CancellationToken;

/// The helper asks the app to close and ends it after 1.5 seconds.
const PATIENCE: Duration = Duration::from_secs(5);

pub(crate) struct Run {
    pub id: String,
    pub task: TaskId,
    pub session: Option<SessionId>,
    pub launch: Launch,
    pub created_at: Millis,
    pub now: watch::Sender<Now>,
    pub output: Output,
    /// While its helper runs.
    pub screen: Mutex<Option<Arc<Screen>>>,
    pub stop: CancellationToken,
}

impl From<Record> for Run {
    fn from(record: Record) -> Self {
        let Record { id, task, session, launch, now, created_at, .. } = record;
        Self {
            id,
            task,
            session,
            launch,
            created_at,
            now: watch::Sender::new(now),
            output: Output::default(),
            screen: Mutex::default(),
            stop: CancellationToken::new(),
        }
    }
}

impl Run {
    pub fn state(&self) -> State {
        self.now.borrow().state
    }
    /// Go from `from` to `to`, unless somebody else was quicker.
    pub fn advance(&self, from: State, to: State) -> bool {
        self.now.send_if_modified(|now| {
            let fits = now.state == from;
            if fits {
                *now = Now { window: now.window, problem: now.problem, ..Now::new(to) };
            }
            fits
        })
    }
}

/// How it went, before that is judged.
enum End {
    /// Something on the machine has to be done first. Nothing was started.
    Blocked(Problem),
    /// The app has ended, or was ended.
    Over(Option<i32>),
    Failed(String),
}

/// What the helper said about the app.
#[derive(Default)]
struct Told {
    code: Option<i32>,
    failure: Option<String>,
    blocked: Option<Problem>,
}

impl Inner {
    /// Start it and stay with it until nothing of it is left.
    pub(crate) async fn carry(self: Arc<Self>, run: Arc<Run>) {
        let scratch = self.scratch.join(&run.id);
        let end = match self.start(&run, &scratch).await {
            Ok((child, program, first)) => self.serve(&run, child, &program, first).await,
            Err(end) => end,
        };
        *run.screen.lock() = None;
        let stopped = run.stop.is_cancelled() || self.life.ended();
        let mut now = run.now.borrow().clone();
        now.detail = None;
        now.exit_code = None;
        now.window = None;
        now.state = match end {
            _ if stopped => State::Stopped,
            End::Blocked(problem) => {
                now.problem = Some(problem);
                State::Asking
            }
            End::Failed(why) => {
                now.detail = Some(why);
                State::Failed
            }
            End::Over(code) => {
                now.exit_code = code;
                State::Exited
            }
        };
        let ended = now.state.has_ended();
        now.ended_at = ended.then(Millis::now);
        if ended {
            now.problem = None;
        }
        remove(&scratch).await;
        if let Err(error) = self.journal.save(&run.id, &now, Some(run.output.tail())).await {
            // The next engine finds it unfinished, and says `lost`.
            tracing::warn!(?error, "how an app ended was not recorded");
        }
        run.now.send_replace(now);
        if ended {
            self.live.lock().runs.remove(&run.id);
        }
        self.tell(run.task);
    }

    async fn start(
        &self,
        run: &Run,
        scratch: &Path,
    ) -> Result<(Child, Program, Option<String>), End> {
        let prepared = tokio::select! {
            prepared = self.prepare(run, scratch) => prepared?,
            () = run.stop.cancelled() => return Err(End::Over(None)),
            () = self.life.until_end() => return Err(End::Over(None)),
        };
        let (spec, program, first) = prepared;
        // From here on it can have happened.
        let child = spec.spawn().map_err(|error| match program.system {
            // It is a script there, and what runs it comes with the system.
            System::Linux if error.has_code("missing-program") => {
                End::Blocked(Problem::LinuxDisplayTools)
            }
            _ => failed(error),
        })?;
        Ok((child, program, first))
    }

    async fn prepare(
        &self,
        run: &Run,
        scratch: &Path,
    ) -> Result<(Spec, Program, Option<String>), End> {
        let now = run.now.borrow().clone();
        self.journal.save(&run.id, &now, None).await.map_err(failed)?;
        let program = self.program.clone().ok_or(End::Blocked(Problem::MissingHelper))?;
        let checkout = self.world.checkout(run.task).await.map_err(failed)?;
        let cwd = folder(&checkout, run.launch.folder.as_deref()).await.map_err(failed)?;
        let environment = self.environments.login().await;
        tokio::fs::create_dir_all(scratch)
            .await
            .context(Kind::Unavailable, "The app's private folder could not be created.")
            .map_err(failed)?;
        match program.check(scratch, environment.clone()).await {
            Some(problem) if problem.stops_launch() => return Err(End::Blocked(problem)),
            problem => self.notice(run, |now| now.problem = problem),
        }
        let mut sdk = None;
        let (file, arguments) = match &run.launch.what {
            What::Program(words) => {
                let (name, rest) = words
                    .split_first()
                    .ok_or_else(|| End::Failed("There is no program to start.".into()))?;
                (find(&environment, name, &cwd).await.map_err(failed)?, rest.to_vec())
            }
            What::Android(device) => {
                let emulator =
                    crate::android::prepare(&environment, device, scratch).await.map_err(failed)?;
                sdk = Some(emulator.sdk);
                (emulator.program, emulator.arguments)
            }
        };
        let (mut spec, first) =
            program.start(&run.launch, (&file, &arguments), &cwd, environment).map_err(failed)?;
        // A program that allows only one of itself, or keeps settings, can keep
        // this run apart with them. Elevenex does when it is being developed.
        spec = spec
            .env("ELEVENEX_TASK_APP_RUN_ID", &run.id)
            .env("ELEVENEX_TASK_APP_RUNTIME_DIR", scratch);
        if let Some(sdk) = sdk {
            spec = spec.env("ANDROID_HOME", sdk);
        }
        Ok((spec, program, first))
    }

    async fn serve(
        &self,
        run: &Arc<Run>,
        mut child: Child,
        program: &Program,
        first: Option<String>,
    ) -> End {
        let (Some(mut stdin), Some(stdout), Some(mut stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            return End::Failed("The app's helper started without its pipes.".into());
        };
        let (screen, mut lines) = Screen::new(program.tongue());
        let printing = {
            let run = run.clone();
            self.life.spawn_graceful(async move {
                let mut chunk = vec![0; 16 * 1024];
                while let Ok(read @ 1..) = stderr.read(&mut chunk).await {
                    run.output.push(&chunk[..read]);
                }
            })
        };
        if program.system != System::Mac {
            run.now.send_modify(|now| now.window = Some(false));
        }
        let told = Mutex::new(Told::default());
        let mut reading = std::pin::pin!(self.listen(run, &screen, stdout, &told));
        let writing = async {
            let mut next = first;
            loop {
                let line = match next.take() {
                    Some(line) => line,
                    None => match lines.recv().await {
                        Some(line) => line,
                        None => return,
                    },
                };
                if stdin.write_all(line.as_bytes()).await.is_err() {
                    // It is gone; reading its output finds out how.
                    std::future::pending::<()>().await;
                }
            }
        };
        let broke = tokio::select! {
            read = &mut reading => Some(read),
            () = async { tokio::join!(writing, screen.keep_looking()); } => None,
            () = run.stop.cancelled() => None,
            () = self.life.until_end() => None,
        };
        // The end of its input tells the helper to stop everything.
        drop(stdin);
        let broke = match broke {
            Some(read) => read,
            None => {
                run.now.send_modify(|now| now.state = State::Stopping);
                self.tell(run.task);
                tokio::time::timeout(PATIENCE, reading).await.unwrap_or(Ok(()))
            }
        };
        screen.end();
        // Whatever it left behind, or did not manage to end, ends here.
        let exit = child.stop(PATIENCE).await;
        drop(child);
        let _ = tokio::time::timeout(Duration::from_millis(500), printing).await;
        let Told { code, failure, blocked } = std::mem::take(&mut *told.lock());
        if let Some(problem) = blocked {
            return End::Blocked(problem);
        }
        if let Some(why) = failure {
            return End::Failed(why);
        }
        if code.is_some() {
            return End::Over(code);
        }
        tracing::warn!(?broke, ?exit, run = %run.id, "the helper of an app ended unexpectedly");
        End::Failed("The app's helper stopped unexpectedly, and the app with it.".into())
    }

    async fn listen(
        &self,
        run: &Run,
        screen: &Arc<Screen>,
        stdout: ChildStdout,
        told: &Mutex<Told>,
    ) -> Result<()> {
        let mut stdout = BufReader::with_capacity(64 * 1024, stdout);
        while let Some(heard) = hear(&mut stdout).await? {
            match heard {
                Heard::Picture(picture) => {
                    screen.picture(picture);
                    if run.now.borrow().problem.is_some_and(Problem::hides_app) {
                        self.notice(run, |now| now.problem = None);
                    }
                }
                Heard::Still(id, png) => screen.still_made(id, png),
                Heard::Receipt(id, flag) => match screen.receipt(id, flag) {
                    Some(News::Needs(problem)) => {
                        self.notice(run, |now| now.problem = Some(problem));
                    }
                    Some(News::Solved(problem)) if run.now.borrow().problem == Some(problem) => {
                        self.notice(run, |now| now.problem = None);
                    }
                    _ => {}
                },
                Heard::Message(message) => {
                    let (word, rest) = message.split_once(' ').unwrap_or((&message, ""));
                    match word {
                        "started" => {
                            *run.screen.lock() = Some(screen.clone());
                            if run.advance(State::Starting, State::Running) {
                                let now = run.now.borrow().clone();
                                if let Err(error) = self.journal.save(&run.id, &now, None).await {
                                    tracing::warn!(
                                        ?error,
                                        "a running app is still recorded as starting"
                                    );
                                }
                                self.tell(run.task);
                            }
                        }
                        "window" => self.notice(run, |now| now.window = Some(true)),
                        "exited" => told.lock().code = rest.parse().ok(),
                        "failed" => told.lock().failure = Some(rest.chars().take(500).collect()),
                        "problem" => match Problem::named(rest) {
                            Some(problem) if problem.stops_launch() => {
                                told.lock().blocked = Some(problem);
                            }
                            problem => self.notice(run, |now| now.problem = problem),
                        },
                        "screen" => screen.told(rest),
                        _ => tracing::debug!(word, "an unknown message of an app's helper"),
                    }
                }
            }
        }
        Ok(())
    }

    fn notice(&self, run: &Run, change: impl FnOnce(&mut Now)) {
        let changed = run.now.send_if_modified(|now| {
            let before = now.clone();
            change(now);
            *now != before
        });
        if changed {
            self.tell(run.task);
        }
    }
}

fn failed(error: Error) -> End {
    tracing::debug!(?error, "an app did not start");
    End::Failed(error.message().to_owned())
}

/// Windows may hold on to a file for a moment after its program has ended. What
/// stays is removed when the engine starts the next time.
async fn remove(folder: &Path) {
    for pause in [0, 100, 400] {
        tokio::time::sleep(Duration::from_millis(pause)).await;
        match tokio::fs::remove_dir_all(folder).await {
            Ok(()) => return,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
            Err(error) => tracing::debug!(%error, "an app's private folder is still in use"),
        }
    }
}
