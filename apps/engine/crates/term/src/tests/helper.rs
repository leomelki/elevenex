//! Programs to run in the terminals: this very test binary, started with the
//! name of one of these. They behave the same on every system and start fast.

use crate::Program;
use std::{
    io::{Read, Write},
    net::{Ipv4Addr, TcpListener},
    time::Duration,
};

/// Only set for programs in a terminal. A plain run of the ignored tests must
/// not get stuck in here.
pub const ENABLED: &str = "TERM_TEST_HELPER";

pub fn program(name: &str) -> Program {
    let own = std::env::current_exe().unwrap().to_str().unwrap().to_owned();
    let test = format!("tests::helper::{name}");
    Program::Vector([&own, &test, "--exact", "--ignored", "--nocapture"].map(String::from).into())
}
/// The same as something to type into a shell.
pub fn command(name: &str) -> String {
    let own = std::env::current_exe().unwrap().to_str().unwrap().replace('\\', "/");
    let call = if cfg!(windows) { "& " } else { "" };
    format!("{call}'{own}' tests::helper::{name} --exact --ignored --nocapture")
}

fn say(text: &str) {
    let mut out = std::io::stdout().lock();
    out.write_all(text.as_bytes()).unwrap();
    out.flush().unwrap();
}
fn enabled() -> bool {
    std::env::var_os(ENABLED).is_some()
}
fn forever() -> ! {
    loop {
        std::thread::sleep(Duration::from_secs(1000));
    }
}

#[test]
#[ignore = "a program for other tests"]
fn listen() {
    if enabled() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        say(&format!("\r\nready on http://localhost:{port}/app?x\r\n"));
        forever();
    }
}

/// A server started by a program that then waits, the way package managers do.
#[test]
#[ignore = "a program for other tests"]
fn family() {
    if enabled() {
        let own = std::env::current_exe().unwrap();
        let test = ["tests::helper::listen", "--exact", "--ignored", "--nocapture"];
        std::process::Command::new(own).args(test).spawn().unwrap().wait().unwrap();
    }
}

pub const FLOOD: usize = 50 * 1024 * 1024;
pub const FLOOD_LINE: usize = 80;

/// Numbered, coloured lines, ending with an exit code.
#[test]
#[ignore = "a program for other tests"]
fn flood() {
    if enabled() {
        print_lines(FLOOD / FLOOD_LINE);
        std::process::exit(9);
    }
}
/// Little output, and gone right after it.
#[test]
#[ignore = "a program for other tests"]
fn burst() {
    if enabled() {
        print_lines(BURST);
        std::process::exit(7);
    }
}
pub const BURST: usize = 3000;

fn print_lines(count: usize) {
    let mut out = std::io::BufWriter::with_capacity(64 * 1024, std::io::stdout().lock());
    for n in 0..count {
        // 80 bytes with the colours and the line break.
        writeln!(out, "\x1b[3{}mline {n:<9}\x1b[0m {:.<54}\r", n % 8, "").unwrap();
    }
    out.flush().unwrap();
}

/// Says each byte it reads, as soon as it does.
#[test]
#[ignore = "a program for other tests"]
fn echo() {
    if enabled() {
        say("echoing\r\n");
        let mut byte = [0];
        while std::io::stdin().read(&mut byte).unwrap() == 1 {
            say(&format!("<{}>", byte[0]));
        }
    }
}
