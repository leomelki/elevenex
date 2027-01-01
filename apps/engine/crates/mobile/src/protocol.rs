use connect::{Device, Host, Viewer};
use serde::{Deserialize, Serialize};

pub const COMMAND_LIMIT: usize = 4096;
pub const VAULT_LIMIT: usize = 256 * 1024;

// The relay permits labels that Android and iOS reject. Keep the actual
// identity and comparison intact, even for blank names or Unicode format
// controls (Cf) and line/paragraph separators (Zl, Zp).
pub fn display_name(name: &str) -> String {
    let unsafe_label = name.chars().any(|c| {
        matches!(c as u32,
            0xad | 0x600..=0x605 | 0x61c | 0x6dd | 0x70f | 0x890..=0x891 | 0x8e2 | 0x180e |
            0x200b..=0x200f | 0x2028..=0x202e | 0x2060..=0x2064 | 0x2066..=0x206f | 0xfeff |
            0xfff9..=0xfffb | 0x110bd | 0x110cd | 0x13430..=0x1343f | 0x1bca0..=0x1bca3 |
            0x1d173..=0x1d17a | 0xe0001 | 0xe0020..=0xe007f
        )
    });
    if name.trim().is_empty() || unsafe_label { "Unnamed device".into() } else { name.to_owned() }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Command {
    SignIn {
        provider: String,
        name: String,
    },
    Confirm {
        code: String,
    },
    Approve {
        id: String,
        code: String,
    },
    Revoke {
        id: String,
        code: String,
    },
    SignOut {},
    Refresh {},
    Open {
        id: String,
        #[serde(default)]
        exports: bool,
    },
    Disconnect {},
    Stored {
        id: u64,
        ok: bool,
    },
}

impl Command {
    pub fn parse(bytes: &[u8]) -> Option<Self> {
        if bytes.len() > COMMAND_LIMIT {
            return None;
        }
        let command = serde_json::from_slice(bytes).ok()?;
        let valid_id =
            |id: &str| id.len() == 64 && id.bytes().all(|c| matches!(c,b'0'..=b'9'|b'a'..=b'f'));
        let valid_code = |code: &str| code.len() <= 64 && !code.chars().any(char::is_control);
        let valid = match &command {
            Self::SignIn { provider, name } => {
                matches!(provider.as_str(), "github" | "google")
                    && !name.trim().is_empty()
                    && name.len() <= 160
                    && !name.chars().any(char::is_control)
            }
            Self::Approve { id, code } | Self::Revoke { id, code } => {
                valid_id(id) && valid_code(code)
            }
            Self::Open { id, .. } => valid_id(id),
            Self::Confirm { code } => valid_code(code),
            _ => true,
        };
        valid.then_some(command)
    }
}

#[derive(Serialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "kebab-case")]
pub enum Phase {
    SignedOut,
    SigningIn,
    Offline,
    Pending,
    Online,
}

// Only this projection crosses into the native UI. Never serialize the
// viewer, its directory/grants or transport errors as state.
#[derive(Serialize)]
pub struct Row {
    id: String,
    name: String,
    code: String,
    host: Option<&'static str>,
    local: bool,
    pending: bool,
    online: bool,
}

impl From<&Device> for Row {
    fn from(device: &Device) -> Self {
        Self {
            id: device.id.clone(),
            name: display_name(&device.name),
            code: device.code.clone(),
            host: device.host.map(|role| match role {
                Host::Desktop => "desktop",
                Host::Server => "server",
            }),
            local: device.local,
            pending: device.pending,
            online: device.online,
        }
    }
}

pub type Problem = Option<&'static str>;

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum Event {
    State {
        phase: Phase,
        #[serde(skip_serializing_if = "Option::is_none")]
        account: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        confirmed: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Problem,
        devices: Vec<Row>,
    },
    Browser {
        url: String,
    },
    Store {
        id: u64,
        value: Option<String>,
    },
    Workspace {
        id: String,
        name: String,
        port: u16,
        launch: String,
    },
    Export {
        #[serde(flatten)]
        event: phone_host::ExportEvent,
    },
    Closed {
        id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Problem,
    },
}

impl Event {
    pub fn signed_out(error: Problem) -> Self {
        Self::State {
            phase: Phase::SignedOut,
            account: None,
            confirmed: None,
            code: None,
            error,
            devices: vec![],
        }
    }

    pub fn signing_in(code: String) -> Self {
        Self::State {
            phase: Phase::SigningIn,
            account: None,
            confirmed: None,
            code: Some(code),
            error: None,
            devices: vec![],
        }
    }

    pub fn account(viewer: &Viewer, devices: &[Device], error: Problem) -> Self {
        let local = devices.iter().find(|d| d.local);
        let phase = match local {
            None => Phase::Offline,
            Some(d) if d.pending => Phase::Pending,
            Some(_) => Phase::Online,
        };
        Self::State {
            phase,
            account: Some(viewer.session().account.clone()),
            confirmed: Some(viewer.confirmed()),
            code: local.map(|d| d.code.clone()),
            error,
            devices: devices.iter().map(Row::from).collect(),
        }
    }
}
