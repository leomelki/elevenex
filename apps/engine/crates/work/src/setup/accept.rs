use super::{Setup, Start, StartWith};
use crate::{
    NewStart, Work,
    checkout::pool,
    held,
    task::{self, Row, Task},
    text,
};
use base::{Error, Millis, RepoId, Result, SessionId, TaskId, digest_hex};
use store::{Connection, OptionalExtension, Outcome, Transaction, params};

#[derive(Clone, Debug)]
pub struct NewTask {
    pub repo: RepoId,
    pub name: String,
    pub start: StartWith,
    /// The same id with the same content returns the task made the first time.
    pub request_id: String,
    /// The conversation that asked for it, if a person did not.
    pub creator: Option<SessionId>,
    /// The creator may close it without asking, until a person keeps it open.
    pub temporary: bool,
    /// Waits in the first conversation.
    pub draft: String,
}

enum Accepted {
    New(TaskId),
    Before(TaskId),
    /// Somebody claimed the branch since its name was made up.
    Taken,
}

impl Work {
    /// Accept a task. It exists from the moment this returns, and gets ready in
    /// the background. Only a request that cannot work as it was made is
    /// refused; what can be solved is saved with the task instead.
    pub async fn create_task(&self, new: NewTask) -> Result<Task> {
        self.create_with(new, None).await
    }

    pub(crate) async fn create_with(
        &self,
        mut new: NewTask,
        start: Option<NewStart>,
    ) -> Result<Task> {
        new.name = task::name(&new.name)?;
        new.draft = task::draft(&new.draft)?;
        new.request_id = text::line(&new.request_id, 100, "a request id")?;
        if new.temporary && new.creator.is_none() {
            return Err(Error::invalid("Only a conversation can create a temporary task."));
        }
        let work = self.clone();
        let id = self.detached(async move { work.accept(new, start).await }).await?;
        Ok(Task::from(&self.row(id).await?))
    }

    /// What became of a request whose reply was lost.
    pub async fn task_by_request(&self, repo: RepoId, request: &str) -> Result<Option<Task>> {
        let request = request.to_owned();
        let read = self.0.store.read(move |db| {
            let id: Option<i64> = db
                .prepare_cached("SELECT id FROM task WHERE request_id = ?1 AND repo_id = ?2")?
                .query_row(params![request, repo.get()], |row| row.get(0))
                .optional()?;
            id.map(|id| Row::load(db, TaskId::from_row(id))).transpose()
        });
        Ok(read.await?.as_ref().map(Task::from))
    }

    async fn accept(&self, new: NewTask, start: Option<NewStart>) -> Result<TaskId> {
        let digest = digest(&new)?;
        match self.accept_new(&new, &digest, start.as_ref()).await {
            Ok(id) => Ok(id),
            // Perhaps because the first of two identical requests has already
            // made the branch this one asks for.
            Err(error) => match self.accepted(&new, &digest).await? {
                Some(id) => Ok(id),
                None => Err(error),
            },
        }
    }

    async fn accepted(&self, new: &NewTask, digest: &str) -> Result<Option<TaskId>> {
        let (request, digest) = (new.request_id.clone(), digest.to_owned());
        self.0.store.read(move |db| before(db, &request, &digest)).await
    }

    async fn accept_new(
        &self,
        new: &NewTask,
        digest: &str,
        held: Option<&NewStart>,
    ) -> Result<TaskId> {
        if let Some(id) = self.accepted(new, digest).await? {
            return Ok(id);
        }
        let repository = self.repository_of(new.repo).await?;
        let common_dir = task::path_text(repository.common_dir())?;
        // Each turn somebody else got a new name in between.
        for _ in 0..50 {
            let common = common_dir.clone();
            let mut taken = self.0.store.read(move |db| pool::claimed(db, &common)).await?;
            if held.is_some() {
                // A lead integrates into its branch, which must not look shared.
                taken.extend(["main", "master", "trunk"].map(str::to_owned));
            }
            let start = Start::decide(&new.start, &new.name, &repository, &taken).await?;
            let branch = start.branch(&repository).await?;
            let (new, digest, held) = (new.clone(), digest.to_owned(), held.cloned());
            let (common, waits) = (common_dir.clone(), held.is_some());
            let write = self.0.store.write(move |db| {
                let setup = Setup::new(start);
                let accepted = insert(db, &new, &digest, &common, &setup, branch.as_deref())?;
                if let (Accepted::New(id), Some(held)) = (&accepted, &held) {
                    held::insert(db, &new.request_id, *id, held)?;
                }
                Ok(accepted)
            });
            match write.await? {
                Accepted::New(id) => {
                    self.0.announce(id);
                    if !waits {
                        self.begin(id);
                    }
                    return Ok(id);
                }
                Accepted::Before(id) => return Ok(id),
                Accepted::Taken => {}
            }
        }
        Err(Error::conflict("No free branch name was found. Choose one.").code("branch-exists"))
    }
}

fn digest(new: &NewTask) -> Result<String> {
    let start = serde_json::to_vec(&new.start)?;
    let creator = new.creator.map(SessionId::get).unwrap_or_default().to_le_bytes();
    Ok(digest_hex([
        &new.repo.get().to_le_bytes()[..],
        new.name.as_bytes(),
        &start,
        &creator,
        &[u8::from(new.temporary)],
        new.draft.as_bytes(),
    ]))
}

fn before(db: &Connection, request: &str, digest: &str) -> Outcome<Option<TaskId>> {
    let known: Option<(i64, Option<String>)> = db
        .prepare_cached("SELECT id, request_digest FROM task WHERE request_id = ?1")?
        .query_row([request], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()?;
    match known {
        Some((_, known)) if known.as_deref() != Some(digest) => {
            Err(Error::conflict("This request id was already used for another task.")
                .code("request-reused")
                .into())
        }
        known => Ok(known.map(|(id, _)| TaskId::from_row(id))),
    }
}

fn insert(
    db: &Transaction<'_>,
    new: &NewTask,
    digest: &str,
    common_dir: &str,
    setup: &Setup,
    branch: Option<&str>,
) -> Outcome<Accepted> {
    if let Some(id) = before(db, &new.request_id, digest)? {
        return Ok(Accepted::Before(id));
    }
    let archived: bool = db.query_row(
        "SELECT p.archived_at IS NOT NULL FROM repo r JOIN project p ON p.id = r.project_id
         WHERE r.id = ?1",
        [new.repo.get()],
        |row| row.get(0),
    )?;
    if archived {
        return Err(Error::conflict("This project is archived. Restore it to add a task.")
            .code("project-archived")
            .into());
    }
    let holder = branch.map(|branch| pool::claimant(db, common_dir, branch, None)).transpose()?;
    let holder = holder.flatten();
    if let (Some(holder), Start::New { branch, named, .. }) = (&holder, &setup.start) {
        if !named {
            return Ok(Accepted::Taken);
        }
        return Err(Error::conflict(format!(
            "The task “{}” already uses the branch “{branch}”.",
            holder.name
        ))
        .code("branch-exists")
        .into());
    }
    let now = Millis::now().0;
    db.execute(
        "INSERT INTO task (repo_id, name, branch, state, step, setup, draft, position, request_id,
                           request_digest, temporary, created_by, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'preparing', 'queued', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)",
        params![
            new.repo.get(),
            new.name,
            // Somebody has it. Preparing finds out whether that is still so.
            branch.filter(|_| holder.is_none()).unwrap_or_default(),
            serde_json::to_string(setup)?,
            new.draft,
            task::top(db)?,
            new.request_id,
            digest,
            new.temporary,
            new.creator.map(SessionId::get),
            now,
        ],
    )?;
    Ok(Accepted::New(TaskId::from_row(db.last_insert_rowid())))
}
