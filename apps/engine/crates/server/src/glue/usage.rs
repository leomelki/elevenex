//! Whether somebody needs the engine.

use crate::app::App;
use remote::Usage;
use std::time::Duration;
use tokio::sync::watch;

/// The desktops that are connected to an engine on another machine.
pub struct Desktops(watch::Sender<usize>);

/// One of them, for as long as this exists.
pub struct Desktop(watch::Sender<usize>);

impl Default for Desktops {
    fn default() -> Self {
        Self(watch::channel(0).0)
    }
}

impl Desktops {
    pub fn arrive(&self) -> Desktop {
        self.0.send_modify(|count| *count += 1);
        Desktop(self.0.clone())
    }
}

impl Drop for Desktop {
    fn drop(&mut self) {
        self.0.send_modify(|count| *count -= 1);
    }
}

/// Counted from what is live, without asking the database.
pub fn usage(app: &App) -> Usage {
    Usage {
        desktops: *app.desktops.0.borrow(),
        agents: app.sessions.busy().len(),
        terminals: app.terminals.live(),
        apps: app.apps.live(),
    }
}

/// The usage once it is not `known` any more.
pub async fn changed(app: &App, known: Usage) -> Usage {
    let mut desktops = app.desktops.0.subscribe();
    loop {
        // Before looking: what happens in between is not missed.
        let revision = app.bus.revision();
        desktops.mark_unchanged();
        let now = usage(app);
        if now != known {
            return now;
        }
        tokio::select! {
            // The sender is in `app`.
            _ = desktops.changed() => {}
            () = app.bus.past(revision) => {}
        }
    }
}

/// Until nobody has needed the engine for this long.
pub async fn until_unused(app: &App, patience: Duration) {
    loop {
        let now = usage(app);
        let changed = changed(app, now);
        if !now.is_none() {
            changed.await;
        } else if tokio::time::timeout(patience, changed).await.is_err() {
            return;
        }
    }
}
