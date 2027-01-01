use crate::protocol::{Event, display_name};
use base::{Error, Result};
use connect::{Device, EngineLink, Relay, Viewer};
use futures_util::future::BoxFuture;
use phone_host::{Launch, PhoneHost, Workspace};
use std::{io, path::PathBuf, sync::Arc};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

pub const LOST: &str = "The workspace is unavailable. Check this machine and open it again.";

pub struct Machine {
    device: Device,
    stage: Stage,
    retiring: TaskTracker,
}

enum Stage {
    Opening(BoxFuture<'static, Result<(Active, Launch)>>),
    Serving(Active),
}

struct Active {
    host: Arc<PhoneHost>,
    link: Arc<EngineLink>,
}

impl Machine {
    pub fn open(
        viewer: Arc<Viewer>,
        relay: Arc<Relay>,
        device: Device,
        data_dir: PathBuf,
        retiring: TaskTracker,
        exports: Option<Arc<crate::events::Events>>,
    ) -> Self {
        let previous = retiring.clone();
        let machine_id = device.id.clone();
        let name = display_name(&device.name);
        let opening = async move {
            // At most one draining host. Never re-dial for its cleanup.
            previous.wait().await;
            if !private_directory(&data_dir) {
                return Err(Error::unavailable(LOST));
            }
            let link = Arc::new(viewer.dial(&relay, &machine_id).await?);
            let workspace = Workspace {
                account_id: viewer.session().account.clone(),
                machine_id,
                name,
                backend_sha: link.ready().version.clone(),
                data_dir,
            };
            let engine = link.clone();
            let (host, launch) =
                PhoneHost::start(workspace, CancellationToken::new(), move || {
                    let engine = engine.clone();
                    async move {
                        engine.open_engine().await.map_err(|_| io::Error::other("Engine closed"))
                    }
                })
                .await
                .map_err(|_| Error::unavailable(LOST))?;
            if let Some(events) = exports {
                let reader = Arc::downgrade(&events);
                let transport = Arc::downgrade(&link);
                let channel = host
                    .enable_exports(
                        move || transport.upgrade().is_some_and(|link| !link.is_closed()),
                        move || {
                            if let Some(events) = reader.upgrade() {
                                events.wake();
                            }
                        },
                    )
                    .ok_or_else(|| Error::unavailable(LOST))?;
                events.attach(channel);
            }
            Ok((Active { host: Arc::new(host), link }, launch))
        };
        Self { device, stage: Stage::Opening(Box::pin(opening)), retiring }
    }

    pub fn id(&self) -> &str {
        &self.device.id
    }

    pub fn serving(&self) -> bool {
        matches!(self.stage, Stage::Serving(_))
    }

    pub fn authorized(&self, devices: &[Device]) -> bool {
        devices.iter().any(|d| {
            d.id == self.device.id
                && d.online
                && d.host == self.device.host
                && d.name == self.device.name
                && d.code == self.device.code
                && !d.pending
                && !d.local
        })
    }

    pub async fn next(&mut self) -> Result<Option<Event>> {
        match &mut self.stage {
            Stage::Opening(future) => {
                let (active, launch) = future.await?;
                let closed = active.link.is_closed();
                self.stage = Stage::Serving(active);
                if closed {
                    return Err(Error::unavailable(LOST));
                }
                let port = launch
                    .url
                    .strip_prefix("http://127.0.0.1:")
                    .and_then(|s| s.strip_suffix("/phone/"))
                    .and_then(|s| s.parse::<u16>().ok())
                    .filter(|&p| p != 0)
                    .ok_or_else(|| Error::unavailable(LOST))?;
                Ok(Some(Event::Workspace {
                    id: self.device.id.clone(),
                    name: display_name(&self.device.name),
                    port,
                    launch: launch.header_value,
                }))
            }
            Stage::Serving(active) => tokio::select! {
                _ = active.link.closed() => Err(Error::unavailable(LOST)),
                _ = active.host.ended() => Ok(None),
            },
        }
    }
}

impl Drop for Machine {
    fn drop(&mut self) {
        if let Stage::Serving(active) = &self.stage {
            let host = active.host.clone();
            let link = active.link.clone();
            host.stop();
            // Keep this generation alive to retire grants on normal disconnect.
            self.retiring.spawn(async move {
                host.close().await;
                link.close();
            });
        }
    }
}
// One generated component directly under the caller's private directory.
// Do not follow a link when reusing an existing enrollment after restart.
fn private_directory(path: &std::path::Path) -> bool {
    let builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    let builder = {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = builder;
        builder.mode(0o700);
        builder
    };
    match builder.create(path) {
        Ok(()) => true,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            path.symlink_metadata().is_ok_and(|m| m.is_dir())
        }
        Err(_) => false,
    }
}
