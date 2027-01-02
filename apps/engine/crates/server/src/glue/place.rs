//! Where conversations run.

use crate::leads;
use base::{Result, TaskId};
use harness::Later;
use session::Place;
use std::path::PathBuf;
use store::Store;
use work::Work;

pub struct Checkouts {
    pub work: Work,
    pub store: Store,
    /// Agents read what people attach from here.
    pub uploads: PathBuf,
}

impl session::Workplace for Checkouts {
    fn place(&self, task: TaskId) -> Later<'_, Result<Place>> {
        Box::pin(async move {
            let checkout = self.work.checkout(task).await?;
            let mut extra_dirs = vec![self.uploads.clone()];
            extra_dirs.extend(leads::folders(&self.store, &self.work, task).await?);
            Ok(Place { cwd: checkout.path, instructions: checkout.instructions, extra_dirs })
        })
    }
}
