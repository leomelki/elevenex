mod request;
mod response;

use qrcode::{Color, QrCode};
use request::{Command, Request};
use serde_json::{Value, json};
use std::io::{BufRead, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use webauthn_authenticator_rs::{
    cable::connect_cable_authenticator,
    error::{CtapError, WebauthnCError},
    types::{CableRequestType, CableState, EnrollSampleStatus},
    ui::UiCallback,
};

#[derive(Debug, PartialEq)]
enum Error {
    Security,
    Unsupported,
    Bluetooth,
    Denied,
    NoCredential,
    Excluded,
    Connection,
    Relay,
    Handshake,
}
type Result<T> = std::result::Result<T, Error>;

impl From<WebauthnCError> for Error {
    fn from(error: WebauthnCError) -> Self {
        match error {
            WebauthnCError::BluetoothError(_)
            | WebauthnCError::PermissionDenied
            | WebauthnCError::NoBluetoothAdapter => Self::Bluetooth,
            WebauthnCError::Ctap(CtapError::Ctap2NoCredentials) => Self::NoCredential,
            WebauthnCError::Ctap(CtapError::Ctap2CredentialExcluded) => Self::Excluded,
            WebauthnCError::Ctap(_) | WebauthnCError::Closed => Self::Denied,
            _ => Self::Connection,
        }
    }
}

fn send(value: Value) {
    let mut out = std::io::stdout().lock();
    if writeln!(out, "{value}").and_then(|_| out.flush()).is_err() {
        std::process::exit(1);
    }
}

#[derive(Debug)]
struct Phone {
    report: fn(Value),
    handshake_started: AtomicBool,
}

impl Phone {
    fn new(report: fn(Value)) -> Self {
        Self {
            report,
            handshake_started: AtomicBool::new(false),
        }
    }

    fn connection_error(&self, error: WebauthnCError) -> Error {
        match error {
            WebauthnCError::BluetoothError(_)
            | WebauthnCError::PermissionDenied
            | WebauthnCError::NoBluetoothAdapter
            | WebauthnCError::NoSelectedToken => Error::Bluetooth,
            _ if self.handshake_started.load(Ordering::Relaxed) => Error::Handshake,
            _ => Error::Relay,
        }
    }
}

impl UiCallback for Phone {
    fn request_pin(&self) -> Option<String> {
        None
    }
    fn request_touch(&self) {}
    fn processing(&self) {}
    fn fingerprint_enrollment_feedback(&self, _: u32, _: Option<EnrollSampleStatus>) {}
    fn cable_qr_code(&self, _: CableRequestType, url: String) {
        let Ok(code) = QrCode::new(url) else {
            std::process::exit(1);
        };
        let qr: String = code
            .into_colors()
            .into_iter()
            .map(|c| if c == Color::Dark { '1' } else { '0' })
            .collect();
        (self.report)(json!({"qr":qr}));
    }
    fn dismiss_qr_code(&self) {
        (self.report)(json!({"status":"connecting"}));
    }
    fn cable_status_update(&self, state: CableState) {
        // The library reports WaitingForAuthenticatorResponse for both
        // handshake reads as well as the actual credential command.
        if state == CableState::Handshaking {
            self.handshake_started.store(true, Ordering::Relaxed);
        }
    }
}

async fn authenticate(request: Request) -> Result<Value> {
    let ui = Phone::new(send);
    let mut phone = connect_cable_authenticator(request.kind(), &ui)
        .await
        .map_err(|error| ui.connection_error(error))?;
    // Only a connected authenticator can receive the credential command.
    send(json!({"status":"verify"}));
    let reply = match &request.command {
        Command::Get(command) => phone.phone_assertion(command.clone()).await?,
        Command::Create(command) => phone.phone_registration(command.clone()).await?,
    };
    request.response(&reply)
}

fn run() -> Result<Value> {
    let mut input = Vec::new();
    std::io::stdin()
        .lock()
        .take(524289)
        .read_until(b'\n', &mut input)
        .map_err(|_| Error::Denied)?;
    if input.len() > 524288 || input.last() != Some(&b'\n') {
        return Err(Error::Unsupported);
    }
    let request = Request::parse(&input)?;
    // The parent holds stdin open as a lifetime lease. Never linger after
    // desktop shutdown, a broken pipe or a stalled Bluetooth framework call.
    std::thread::spawn(|| {
        let _ = std::io::stdin().read(&mut [0]);
        std::process::exit(1);
    });
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .map_err(|_| Error::Connection)?;
    runtime.block_on(async {
        tokio::time::timeout(std::time::Duration::from_secs(120), authenticate(request))
            .await
            .map_err(|_| Error::Denied)?
    })
}

fn main() {
    // Never print protocol errors, Bluetooth identifiers or ceremony material.
    std::panic::set_hook(Box::new(|_| {}));
    match run() {
        Ok(response) => send(json!({"response":response})),
        Err(error) => send(json!({"error":format!("{error:?}")})),
    }
}

#[cfg(test)]
mod tests;
