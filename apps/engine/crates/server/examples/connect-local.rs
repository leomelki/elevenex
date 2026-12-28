//! `elevenex-engine connect …` with a service on this machine instead of the
//! real one, for `tests/service.rs`.

#[cfg(target_os = "linux")]
#[tokio::main]
async fn main() -> std::process::ExitCode {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let arguments: Vec<&str> = arguments.iter().map(String::as_str).collect();
    let port = std::env::var("CONNECT_PORT").ok().and_then(|port| port.parse().ok());
    let relay = connect::Relay::local(port.unwrap_or(1));
    match server::service::run_with(relay, &arguments).await {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{}", error.message());
            std::process::ExitCode::FAILURE
        }
    }
}

#[cfg(not(target_os = "linux"))]
fn main() {}
