//! The devices of an account, as the service lists them and as far as they can be
//! believed.

use crate::identity::{is_account, is_id, pairing_code, root_of};
use base::{Error, Result};
use serde::Deserialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Host {
    Desktop,
    Server,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Entry {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub host: Option<Host>,
    pub grant: Option<String>,
    /// Nobody has approved it yet.
    pub pending: bool,
    pub online: bool,
}

#[derive(Clone, Debug)]
pub struct Directory {
    pub account: String,
    pub root: String,
    devices: Vec<Entry>,
    own: String,
}

impl Directory {
    /// `known` are the account and the root that this device has seen before.
    pub fn read(bytes: &[u8], own: &str, known: Option<(&str, &str)>) -> Result<Self> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Listed {
            account: String,
            devices: Vec<Entry>,
        }
        let bad = || Error::invalid("Elevenex Connect answered in an unknown way.");
        let Listed { account, devices } = serde_json::from_slice(bytes).map_err(|_| bad())?;
        let mut ids: Vec<&str> = devices.iter().map(|device| &*device.id).collect();
        ids.sort_unstable();
        ids.dedup();
        let sound = is_account(&account)
            && (1..=32).contains(&devices.len())
            && ids.len() == devices.len()
            && ids.binary_search(&own).is_ok()
            && devices.iter().all(|device| {
                is_id(&device.id)
                    && (1..=160).contains(&device.name.len())
                    && !device.name.chars().any(char::is_control)
                    && !(device.pending && (device.host.is_some() || device.grant.is_some()))
            });
        if !sound {
            return Err(bad());
        }
        let mut root: Option<String> = None;
        for device in devices.iter().filter(|device| !device.pending) {
            let of = root_of(&account, &device.id, device.grant.as_deref())?;
            if root.as_ref().is_some_and(|root| *root != of) {
                return Err(changed());
            }
            root = Some(of);
        }
        let root = root.ok_or_else(bad)?;
        if known.is_some_and(|known| known != (&account, &root)) {
            return Err(changed());
        }
        Ok(Self { account, root, devices, own: own.to_owned() })
    }

    pub fn own(&self) -> &Entry {
        // Checked when it was read.
        self.device(&self.own).unwrap_or(&self.devices[0])
    }
    pub fn devices(&self) -> &[Entry] {
        &self.devices
    }

    pub fn device(&self, id: &str) -> Option<&Entry> {
        self.devices.iter().find(|device| device.id == id)
    }
    /// Whether this other device may come in.
    pub fn admits(&self, id: &str) -> bool {
        id != self.own && self.device(id).is_some_and(|device| !device.pending)
    }
    /// The codes and names of those that wait to be approved.
    pub fn waiting(&self) -> Result<Vec<(String, &Entry)>> {
        let waiting = self.devices.iter().filter(|device| device.pending && device.id != self.own);
        waiting.map(|device| Ok((self.code(&device.id)?, device))).collect()
    }
    pub fn code(&self, id: &str) -> Result<String> {
        pairing_code(&self.account, &self.root, id)
    }
}

fn changed() -> Error {
    Error::forbidden("The devices of this account do not belong together any more.")
}
