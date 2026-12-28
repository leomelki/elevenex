//! What the crates need of each other, each in terms of the crate it is for.

mod activity;
mod apps;
mod arguments;
mod browser;
mod changes;
mod conversations;
mod editors;
mod files;
mod lookers;
mod media;
mod parts;
mod place;
mod uploads;
mod usage;

pub use self::files::{CheckoutFiles, Watcher};
pub use activity::{Activity, activity};
pub use apps::{AppTools, TasksForApps};
pub use browser::{BrowserTools, TasksForBrowsers, ports};
pub use changes::Recorded;
pub use conversations::{Talk, tell_when_idle};
pub use editors::{Editors, Leads, Upload, Workspace, absolute};
pub use lookers::{Look, Lookers};
pub use media::MediaIn;
pub use parts::Parts;
pub use place::Checkouts;
pub use uploads::Uploads;
pub use usage::{Desktop, Desktops, changed, until_unused, usage};
