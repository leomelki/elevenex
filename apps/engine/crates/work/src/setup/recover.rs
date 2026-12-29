use crate::{
    Work,
    task::{FinishRequest, State},
};
use base::TaskId;

/// What an unsettled task needs.
enum Next {
    Prepare,
    CleanUp,
    Asked(FinishRequest),
}

impl Work {
    /// Go on with what an earlier run did not finish. Tasks accepted while this
    /// runs take care of themselves; beginning one twice does nothing.
    pub(crate) async fn recover(&self) {
        if let Err(error) = self.recover_allocations().await {
            tracing::error!(?error, "unclaimed checkouts could not be reconciled");
            return;
        }
        let read = self.0.store.read(|db| {
            let mut select = db.prepare(
                "SELECT id, state, finish_request FROM task
                 WHERE state IN ('preparing', 'finishing') OR finish_request IS NOT NULL
                 ORDER BY id",
            )?;
            let rows = select.query_map([], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get(2)?))
            })?;
            let mut unsettled = Vec::new();
            for row in rows {
                let (id, state, request): (_, _, Option<String>) = row?;
                let next = match (State::parse(&state), request) {
                    (Some(State::Preparing), _) => Next::Prepare,
                    (Some(State::Finishing), _) => Next::CleanUp,
                    (_, Some(request)) => Next::Asked(serde_json::from_str(&request)?),
                    _ => continue,
                };
                unsettled.push((TaskId::from_row(id), next));
            }
            Ok(unsettled)
        });
        let unsettled = match read.await {
            Ok(unsettled) => unsettled,
            Err(error) => {
                tracing::error!(?error, "unfinished tasks could not be read");
                return;
            }
        };
        // Each waits for its repository's turn and for a free Git process, so
        // starting all of them at once does not make them run at once.
        for (id, next) in unsettled {
            match next {
                Next::Prepare => self.begin(id),
                Next::CleanUp => self.go_on_closing(id),
                Next::Asked(request) => {
                    // Its conversation did not survive, so it is idle.
                    let work = self.clone();
                    self.0.life.spawn(async move { work.finish_as_asked(id, request).await });
                }
            }
        }
    }

    fn go_on_closing(&self, id: TaskId) {
        let work = self.clone();
        self.0.life.spawn(async move {
            let alone = work.0.turn(id).alone().await;
            // Asked to be closed in this run too, and done by now.
            if work.row(id).await.is_ok_and(|row| row.state == State::Finishing) {
                Box::pin(work.clean_up(id, alone)).await;
            }
        });
    }
}
