//! Snapshots against the output they stand for, and both against xterm.js.

use super::{
    buffer::{Buffer, SCROLLBACK},
    row::{CLUSTER, Cell, Row, UNDERLINE},
    *,
};
use std::fmt::Write;

fn screen(cols: u16, rows: u16) -> Screen {
    Screen::new(Size { cols, rows }, SCROLLBACK, None)
}
fn fed(cols: u16, rows: u16, output: &str) -> Screen {
    let mut screen = screen(cols, rows);
    screen.feed(output.as_bytes());
    screen
}

/// Everything about a screen that can be seen or can influence later output.
/// `xterm.cjs` writes the same description of an xterm.js instance.
fn describe(screen: &Screen) -> Vec<String> {
    let modes = &screen.modes;
    let mut all = Vec::new();
    for (name, buffer) in [("normal", &screen.normal), ("alternate", &screen.alternate)] {
        if name == "alternate" && !screen.on_alternate {
            continue;
        }
        let first = buffer.top() - buffer.top().min(SCROLLBACK);
        all.push(format!(
            "{name} above {} region {:?} saved {},{} {} {} tabs {:?}",
            buffer.top() - first,
            buffer.region,
            buffer.saved.x.min(buffer.columns - 1),
            buffer.saved.y.clamp(0, buffer.rows as isize - 1),
            style(screen, buffer.saved.pen),
            buffer.saved.graphics,
            (0..buffer.columns).filter(|x| buffer.tabs[*x]).collect::<Vec<_>>(),
        ));
        for (index, row) in buffer.lines.iter().enumerate().skip(first) {
            // Whether the very first row continued one that is gone is lost.
            let wrapped = row.wrapped && index > first;
            all.push(format!("{}{}", if wrapped { '+' } else { '|' }, cells(screen, row)));
        }
    }
    let buffer = screen.active();
    all.push(format!("cursor {},{}", buffer.x, buffer.y));
    all.push(format!("pen {} drawing {}", style(screen, screen.pen), screen.drawing));
    all.push(format!(
        "modes {}",
        [
            modes.application_cursor,
            modes.application_keypad,
            modes.bracketed_paste,
            modes.focus_events,
            modes.origin,
            modes.wrap,
            modes.reverse_wrap,
            modes.insert,
            modes.newline,
            modes.cursor_hidden,
            modes.cursor_blink,
        ]
        .map(|on| if on { '1' } else { '0' })
        .iter()
        .collect::<String>()
    ));
    all.push(format!("mouse {} {}", modes.mouse, modes.mouse_encoding));
    all
}
fn cells(screen: &Screen, row: &Row) -> String {
    let mut text = String::new();
    for cell in row.cells().iter() {
        match (cell.is_empty(), cell.width()) {
            (true, 0) => {}
            (true, _) => write!(text, "_{}", style(screen, cell.blank())).unwrap(),
            _ => write!(text, "{}{}", screen.glyph_text(cell.glyph), style(screen, cell.style()))
                .unwrap(),
        }
    }
    text.trim_end_matches('_').to_owned()
}
fn style(screen: &Screen, cell: Cell) -> String {
    let extra = screen.extras.get(cell.extra.into());
    // A colour for an underline that is not drawn shows nowhere.
    let underline = if cell.flags & UNDERLINE == 0 { 0 } else { extra.underline };
    let link = extra.link.as_deref().map(|link| String::from_utf8_lossy(link).into_owned());
    if (Cell { extra: 0, ..cell.style() }) == Cell::default() && link.is_none() {
        return String::new();
    }
    format!(
        "<{:x} {:x} {:x} {underline:x} {}>",
        cell.fg,
        cell.bg,
        cell.style().flags,
        link.unwrap_or_default()
    )
}

#[track_caller]
fn assert_same(what: &str, left: &[String], right: &[String]) {
    if left != right {
        let at =
            left.iter().zip(right).position(|(l, r)| l != r).unwrap_or(left.len().min(right.len()));
        panic!(
            "{what}: line {at} differs\n  left: {:?}\n right: {:?}\n{} / {} lines",
            left.get(at),
            right.get(at),
            left.len(),
            right.len()
        );
    }
}

/// Saving a cursor loses part of the style in xterm.js: how a line is drawn and
/// the link. Sessions therefore never save while they use those.
const CALM: &str = "\x1b[24m\x1b]8;;\x07";

/// Repeatable pseudo-random numbers (splitmix64).
struct Dice(u64);
impl Dice {
    fn roll(&mut self, sides: u64) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        (z ^ (z >> 31)) % sides
    }
    fn pick<'a>(&mut self, from: &[&'a str]) -> &'a str {
        from[self.roll(from.len() as u64) as usize]
    }

    /// One thing a program might print.
    fn piece(&mut self, out: &mut String, wrapping: bool) {
        let small = |dice: &mut Self| match dice.roll(5) {
            0 => String::new(),
            1 => "0".to_owned(),
            _ => (1 + dice.roll(12)).to_string(),
        };
        match self.roll(100) {
            0..=29 => {
                for _ in 0..=self.roll(30) {
                    out.push(char::from(b'!' + self.roll(94) as u8));
                    if self.roll(6) == 0 {
                        out.push(' ');
                    }
                }
            }
            30..=39 => out.push_str("\r\n"),
            // Without wrapping, xterm.js joins marks to the wrong character
            // when a wide one did not fit.
            40..=44 if !wrapping => out.push('x'),
            40..=44 => {
                let text =
                    ["日本", "é", "e\u{301}", "😀", "a\u{301}\u{302}", "─", "\u{301}", "⚠\u{fe0f}"];
                out.push_str(self.pick(&text));
            }
            45..=48 => {
                out.push_str(self.pick(&["\n", "\r", "\x08", "\t", "\x1bM", "\x1bD", "\x1bE"]))
            }
            49..=62 => {
                let last =
                    self.pick(&["A", "B", "C", "D", "E", "F", "G", "d", "I", "Z", "a", "e", "`"]);
                let count = small(self);
                write!(out, "\x1b[{count}{last}").unwrap();
            }
            63..=66 => {
                let (row, column) = (small(self), small(self));
                write!(out, "\x1b[{row};{column}H").unwrap();
            }
            67..=74 => {
                let last =
                    self.pick(&["@", "P", "X", "L", "M", "S", "T", " @", " A", "'}", "'~", "b"]);
                let count = small(self);
                write!(out, "\x1b[{count}{last}").unwrap();
            }
            75..=78 => {
                // Erasing upwards from the last column makes xterm.js change or
                // look for a row that has nothing to do with it.
                out.push_str(self.pick(&[
                    "\x1b[J",
                    "\r\x1b[1J",
                    "\x1b[2J",
                    "\x1b[K",
                    "\x1b[1K",
                    "\x1b[2K",
                    "\x1b[3J\x1b[24m\x1b]8;;\x07\x1b7",
                ]));
            }
            79..=88 => {
                let codes = [
                    "",
                    "0",
                    "1",
                    "3;4",
                    "7",
                    "31",
                    "42",
                    "38;5;200",
                    "48;2;1;2;3",
                    "4:3",
                    "58;5;9",
                    "59",
                    "22;24",
                    "49",
                    "39;49",
                    "91;105",
                    "9;53",
                    "48;5;4",
                ];
                write!(out, "\x1b[{}m", self.pick(&codes)).unwrap();
            }
            89..=90 => {
                let (top, bottom) = (small(self), small(self));
                write!(out, "\x1b[{top};{bottom}r").unwrap();
            }
            91..=95 => {
                let mode = self.pick(&[
                    "?1",
                    "?6",
                    if wrapping { "?1" } else { "?7" },
                    "?25",
                    "?45",
                    "?66",
                    "?1000",
                    "?1002",
                    "?1006",
                    "?1004",
                    "?1049",
                    "?1049",
                    "?47",
                    "?2004",
                    "4",
                    "4",
                    "20",
                    "?12",
                ]);
                let on = self.roll(3);
                write!(out, "{CALM}\x1b[{mode}{}", if on == 0 { 'h' } else { 'l' }).unwrap();
            }
            96 => out.push_str(self.pick(&[
                "\x1b(0",
                "\x1b(B",
                "\x1b)0",
                "\x0e",
                "\x0f",
                "\x1b(B\x0f",
            ])),
            97 => {
                out.push_str(CALM);
                out.push_str(self.pick(&["\x1b7", "\x1b8", "\x1b[s", "\x1b[u"]));
            }
            98 => out
                .push_str(self.pick(&["\x1bH", "\x1b[g", "\x1b[3g", "\x1b[!p", "\x1b#8", "\x1bc"])),
            _ => out.push_str(self.pick(&[
                "\x1b]8;;http://a/\x07",
                "\x1b]8;id=1;http://b/\x1b\\",
                "\x1b]8;;\x07",
                "\x1b]0;title\x07",
            ])),
        }
    }
}

enum Step {
    Output(Vec<u8>),
    Resize(Size),
}

struct Case {
    size: Size,
    conpty: Option<Conpty>,
    steps: Vec<Step>,
}

/// A session of a few hundred things, with the window resized now and then.
fn case(seed: u64, resizing: bool) -> Case {
    let mut dice = Dice(seed);
    let size =
        |dice: &mut Dice| Size { cols: 2 + dice.roll(30) as u16, rows: 2 + dice.roll(12) as u16 };
    let first = size(&mut dice);
    let wrapping = seed % 5 != 0;
    let mut steps = Vec::new();
    for _ in 0..4 + dice.roll(8) {
        let mut out = String::new();
        for _ in 0..dice.roll(40) {
            dice.piece(&mut out, wrapping);
        }
        steps.push(Step::Output(out.into_bytes()));
        if resizing && dice.roll(2) == 0 {
            steps.push(Step::Resize(size(&mut dice)));
        }
    }
    let conpty = [None, Some(Conpty(26100)), Some(Conpty(19045))][dice.roll(3) as usize];
    Case { size: first, conpty, steps }
}

fn play(case: &Case) -> Screen {
    let mut screen = Screen::new(case.size, SCROLLBACK, case.conpty);
    for step in &case.steps {
        match step {
            Step::Output(bytes) => screen.feed(bytes),
            Step::Resize(size) => screen.resize(*size),
        }
    }
    screen
}

#[test]
fn a_snapshot_and_the_rest_equal_the_whole() {
    for seed in 0..1500 {
        let case = case(seed, true);
        let mut whole = Screen::new(case.size, SCROLLBACK, case.conpty);
        let mut restored = Vec::new();
        for step in &case.steps {
            match step {
                Step::Resize(size) => {
                    whole.resize(*size);
                    restored.iter_mut().for_each(|copy: &mut Screen| copy.resize(*size));
                }
                Step::Output(bytes) => {
                    // Cut anywhere, also inside a sequence or a character.
                    let (before, after) = bytes.split_at(bytes.len() / 2);
                    whole.feed(before);
                    let buffer = whole.active();
                    let last = buffer.row(buffer.y).get(buffer.columns - 1);
                    if buffer.x == buffer.columns && last.is_empty() {
                        // The one thing no output can recreate: the cursor past
                        // an edge that was erased. It comes back as a space.
                        whole.feed(after);
                        restored.iter_mut().for_each(|copy| {
                            copy.feed(before);
                            copy.feed(after);
                        });
                        continue;
                    }
                    let mut copy = Screen::new(whole.size(), SCROLLBACK, case.conpty);
                    copy.feed(&whole.snapshot(usize::MAX));
                    let unfinished = (whole.at() - whole.settled()) as usize;
                    copy.feed(&before[before.len() - unfinished..]);
                    assert_same(&format!("seed {seed}"), &describe(&whole), &describe(&copy));
                    restored.push(copy);
                    whole.feed(after);
                    restored.iter_mut().for_each(|copy| {
                        // Only the newest one has not seen the second half.
                        copy.feed(after);
                    });
                    restored.drain(..restored.len().saturating_sub(1));
                }
            }
            for copy in &restored {
                assert_same(&format!("seed {seed}, later"), &describe(&whole), &describe(copy));
            }
        }
    }
}

#[test]
fn a_snapshot_keeps_what_a_person_would_miss() {
    let full = "one\r\n\x1b[1;38;2;9;8;7mbold\x1b[0m 日本 \x1b[4:3;58;5;1mcurly\x1b[m\r\n\
        \x1b]8;;https://e.x/;y\x07link\x1b]8;;\x07 \x1b(0qqq\x1b(B e\u{301}\r\n\
        a line that is longer than the window is wide\r\n\x1b[44m\x1b[K\x1b[m\r\n$ typed";
    let mut original = fed(20, 6, full);
    for round in 0..200 {
        original.feed(format!("line {round}\r\n").as_bytes());
    }
    original.feed(b"\x1b]4;1;rgb:ff/00/00\x07\x1b[?2004h\x1b[?1h\x1b[?1000h\x1b[?1006h$ \x1b[5 q");
    original.feed(b"\x1b]2;my title\x07\x1b[?1049h\x1b[2;5r\x1b[?25l\x1b[3;4Hmenu");
    let snapshot = original.snapshot(usize::MAX);
    let copy = fed(20, 6, std::str::from_utf8(&snapshot).unwrap());
    assert_same("full screen", &describe(&original), &describe(&copy));
    assert_eq!((&copy.title, &copy.colours), (&original.title, &original.colours));
    assert_eq!(copy.modes, original.modes);
    assert!(copy.tail(0, 500, usize::MAX).ends_with("menu"));
    // Leaving the program brings the shell back, with everything above it.
    let (mut original, mut copy) = (original, copy);
    original.feed(b"\x1b[?1049l");
    copy.feed(b"\x1b[?1049l");
    assert_same("shell", &describe(&original), &describe(&copy));
    let text = copy.tail(0, 500, usize::MAX);
    assert!(text.starts_with("one\nbold 日本 curly\nlink ─── e\u{301}\na line that is longer than the window is wide\n"), "{text}");
}

#[test]
fn a_snapshot_stays_within_its_budget() {
    let mut original = screen(80, 24);
    for line in 0..5000 {
        original.feed(format!("\x1b[38;5;{}mline {line}\r\n", line % 256).as_bytes());
    }
    let whole = original.snapshot(usize::MAX);
    let small = original.snapshot(20_000);
    assert!(whole.len() > 20_000 && small.len() <= 20_000);
    let mut copy = screen(80, 24);
    copy.feed(&small);
    assert!(copy.normal.top() > 100);
    assert_eq!(copy.view(10_000), original.view(10_000));
}

#[test]
fn resizing_rejoins_and_rewraps_lines() {
    let mut screen = fed(10, 4, "0123456789abcdefghij\r\n日本日本日本\r\n$ ");
    let text = |screen: &Screen| screen.view(1000).text;
    assert_eq!(text(&screen), "abcdefghij\n日本日本日\n本\n$");
    screen.resize(Size { cols: 20, rows: 4 });
    assert_eq!(text(&screen), "0123456789abcdefghij\n日本日本日本\n$");
    screen.resize(Size { cols: 5, rows: 8 });
    assert_eq!(text(&screen), "01234\n56789\nabcde\nfghij\n日本\n日本\n日本\n$");
    screen.resize(Size { cols: 40, rows: 8 });
    assert_eq!(text(&screen), "0123456789abcdefghij\n日本日本日本\n$");
    assert_eq!(screen.tail(0, 10, 100), "0123456789abcdefghij\n日本日本日本\n$");
}

#[test]
fn reads_each_change_once_as_it_looks_now() {
    let mut screen = screen(20, 5);
    let read = |screen: &Screen, from| {
        let page = screen.changed(from, 1000);
        assert!(!page.more && !page.gap, "{page:?}");
        (page.text, page.next)
    };
    screen.feed(b"$ build\r\n\r\ncompiling a very long file name\r\n10%");
    let (text, next) = read(&screen, Position::default());
    assert_eq!(text, "$ build\n\ncompiling a very long file name\n10%");
    assert_eq!(read(&screen, next).0, "");
    screen.feed(b"\r50%\r99%");
    let (text, next) = read(&screen, next);
    assert_eq!(text, "99%", "a progress bar is one line");
    // Drawing the same again is not a change.
    screen.feed(b"\r99%\x1b[K");
    assert_eq!(read(&screen, next).0, "");
    screen.feed(b"\r\ndone\r\n");
    let (text, next) = read(&screen, next);
    assert_eq!(text, "done");
    screen.resize(Size { cols: 8, rows: 3 });
    assert_eq!(read(&screen, next).0, "", "neither is a new width");
}

#[test]
fn pages_through_long_output_without_losing_anything() {
    let mut screen = screen(30, 5);
    let lines: Vec<_> = (0..300).map(|n| format!("line {n}{}", "x".repeat(n % 70))).collect();
    screen.feed(lines.join("\r\n").as_bytes());
    let (mut position, mut text) = (Position::default(), String::new());
    let mut pages = 0;
    loop {
        let page = screen.changed(position, 50);
        assert!(page.text.len() <= 50 && !page.gap);
        text.push_str(&page.text);
        position = page.next;
        pages += 1;
        if !page.more {
            break;
        }
    }
    assert_eq!(text, lines.join("\n"));
    assert!(pages > 100);
}

/// Progress displays rewrite lines above others that then change no more. Small
/// pages must neither turn in circles there nor leave anything out.
#[test]
fn pages_through_lines_that_are_rewritten_out_of_order() {
    let mut dice = Dice(7);
    for round in 0..300 {
        let mut screen = fed(40, 12, "\x1b[?7l");
        let limit = 8 + dice.roll(60) as usize;
        let (mut position, mut pages) = (Position::default(), 0);
        // What a reader knows of each line. Every text names its line first.
        let mut known = [const { String::new() }; 10];
        let mut unfinished = 0;
        let mut read = |screen: &Screen, known: &mut [String; 10]| {
            loop {
                let from = position;
                let page = screen.changed(from, limit);
                assert!(page.text.len() <= limit, "round {round}: {page:?}");
                position = page.next;
                pages += 1;
                assert!(pages < 5000, "round {round} goes in circles at {position:?}");
                for line in page.text.lines().filter(|line| !line.is_empty()) {
                    if line.starts_with('#') {
                        let at = usize::from(line.as_bytes()[1] - b'0');
                        known[at] = line.to_owned();
                        if page.next.skip > 0 {
                            unfinished = at;
                        }
                    } else {
                        // The rest of the line that did not fit the page before.
                        known[unfinished].push_str(line);
                    }
                }
                if !page.more {
                    break;
                }
                if dice.roll(4) == 0 {
                    break;
                }
            }
        };
        let mut writer = Dice(round);
        let mut shown = [const { String::new() }; 10];
        for _ in 0..40 {
            let line = writer.roll(10) as usize;
            let text = format!("#{line}{}", "abcdefghij".repeat(writer.roll(7) as usize));
            screen.feed(format!("\x1b[{};1H\x1b[2K{text}", line + 1).as_bytes());
            // The window is narrower than the longest ones.
            shown[line] = text.chars().take(40).collect();
            if writer.roll(5) == 0 {
                read(&screen, &mut known);
            }
        }
        for _ in 0..200 {
            read(&screen, &mut known);
        }
        for (known, shown) in known.iter().zip(&shown) {
            // Without wrapping, the last column holds the last character.
            let same = known.len().min(39);
            assert_eq!((known.len(), &known[..same]), (shown.len(), &shown[..same]));
        }
    }
}

#[test]
fn shows_what_is_in_sight_and_what_follows_but_nothing_older() {
    let mut screen = screen(40, 5);
    for n in 0..20 {
        screen.feed(format!("private {n}\r\n").as_bytes());
    }
    screen.feed(b"$ ");
    let floor = screen.out_of_sight();
    let text = |screen: &Screen| {
        let page = screen.changed(Position { after: floor, skip: 0 }, 1000);
        assert_eq!(page.text, screen.tail(floor, 100, 1000));
        assert!(!page.gap);
        page.text
    };
    assert_eq!(text(&screen), "private 16\nprivate 17\nprivate 18\nprivate 19\n$");
    screen.feed(b"ls\r\na\r\nb\r\nc\r\nd\r\ne\r\n$ ");
    assert!(text(&screen).starts_with("private 16\n") && text(&screen).ends_with("\nd\ne\n$"));
    // Behind a full-screen program is what it covers.
    screen.feed(b"\x1b[?1049h\x1b[Hmenu");
    let floor = screen.out_of_sight();
    assert_eq!(screen.tail(floor, 100, 1000), "menu");
    screen.feed(b"\x1b[?1049l\r\nback");
    assert_eq!(screen.tail(floor, 100, 1000), "back");
}

#[test]
fn says_when_output_is_gone() {
    let mut screen = Screen::new(Size { cols: 80, rows: 24 }, 100, None);
    for n in 0..500 {
        screen.feed(format!("{n}\r\n").as_bytes());
    }
    let page = screen.changed(Position::default(), 100_000);
    assert!(page.gap && page.text.starts_with("377\n") && page.text.ends_with("499"));
    assert!(!screen.changed(page.next, 100).gap);
    let next = page.next;
    screen.feed(b"more\r\n\x1bc");
    assert!(screen.changed(next, 100).gap, "a reset throws output away");
}

#[test]
fn answers_like_the_app_would() {
    let screen = fed(80, 24, "\x1b[?2004h\x1b[5;10r\x1b[3;7H");
    let answer = |query| String::from_utf8(screen.answer(query)).unwrap();
    assert_eq!(answer(Query::Cursor { private: false }), "\x1b[3;7R");
    assert_eq!(answer(Query::Cursor { private: true }), "\x1b[?3;7R");
    assert_eq!(answer(Query::Mode { private: true, mode: 2004 }), "\x1b[?2004;1$y");
    assert_eq!(answer(Query::Mode { private: true, mode: 25 }), "\x1b[?25;1$y");
    assert_eq!(answer(Query::Mode { private: true, mode: 1049 }), "\x1b[?1049;2$y");
    assert_eq!(answer(Query::Mode { private: false, mode: 99 }), "\x1b[99;0$y");
    assert_eq!(answer(Query::Setting(*b"r\0")), "\x1bP1$r5;10r\x1b\\");
}

#[test]
fn links_and_marks_nobody_shows_are_forgotten() {
    let mut screen = Screen::new(Size { cols: 80, rows: 24 }, 50, None);
    for n in 0..40_000 {
        screen.feed(format!("\x1b]8;;http://x/{n}\x07{n}\x1b]8;;\x07\r\n").as_bytes());
    }
    let last = screen.normal.row(22).get(0);
    assert_eq!(
        screen.extras.get(last.extra.into()).link.as_deref(),
        Some(b";http://x/39999".as_slice())
    );
    assert!(last.extra < 8200 && last.glyph & CLUSTER == 0);
}

#[test]
fn a_flood_is_parsed_quickly_and_in_bounded_memory() {
    let mut block = Vec::new();
    while block.len() < 1024 * 1024 {
        block.extend_from_slice(
            b"\x1b[32m   Compiling\x1b[0m something v1.2.3 (/home/me/project/some/where)\r\n",
        );
    }
    let mut screen = screen(120, 40);
    let started = std::time::Instant::now();
    for _ in 0..16 {
        screen.feed(&block);
    }
    let speed = 16.0 / started.elapsed().as_secs_f64();
    eprintln!("parsed at {speed:.0} MiB/s");
    let kept: usize = screen.normal.lines.iter().map(|row| row.cells().len()).sum();
    assert!(screen.normal.lines.len() == SCROLLBACK + 40 && kept < 200_000);
}

/// Plays random sessions in the real xterm.js and compares every cell. Needs
/// Node and the app's `@xterm` packages. Sessions that hit a bug which makes
/// xterm.js throw (erasing upwards from the last cell) come back empty.
#[test]
#[ignore = "needs node and the app's node_modules"]
fn behaves_like_xterm() {
    // It forgets a link's address when the row it was opened on is erased.
    let anonymous = |lines: Vec<String>| -> Vec<String> {
        let mut plain = Vec::new();
        for line in lines {
            plain.push(line.replace("id=1;http://b/", "link").replace(";http://a/", "link"));
        }
        plain
    };
    let cases: Vec<_> = (0..4000).map(|seed| case(seed, seed % 2 == 0)).collect();
    let job = |size: Size, conpty: Option<Conpty>, steps: Vec<serde_json::Value>| {
        serde_json::json!({
            "cols": size.cols, "rows": size.rows, "build": conpty.map(|build| build.0), "steps": steps,
        })
    };
    let step = |step: &Step| match step {
        Step::Output(bytes) => serde_json::json!(String::from_utf8_lossy(bytes)),
        Step::Resize(size) => serde_json::json!([size.cols, size.rows]),
    };
    let mut jobs = Vec::new();
    for case in &cases {
        jobs.push(job(case.size, case.conpty, case.steps.iter().map(step).collect()));
        // The same session joined half way through.
        let half = case.steps.len() / 2;
        let start = Case { size: case.size, conpty: case.conpty, steps: Vec::new() };
        let mut screen = play(&start);
        for step in &case.steps[..half] {
            match step {
                Step::Output(bytes) => screen.feed(bytes),
                Step::Resize(size) => screen.resize(*size),
            }
        }
        let snapshot = String::from_utf8(screen.snapshot(usize::MAX)).unwrap();
        let steps = std::iter::once(serde_json::json!(snapshot))
            .chain(case.steps[half..].iter().map(step))
            .collect();
        jobs.push(job(screen.size(), case.conpty, steps));
    }
    let results = xterm(&jobs);
    let (mut wrong, mut compared) = (Vec::new(), 0);
    for (seed, (case, pair)) in cases.iter().zip(results.chunks(2)).enumerate() {
        if pair.iter().any(Vec::is_empty) {
            continue;
        }
        compared += 1;
        let ours = anonymous(describe(&play(case)));
        for (what, theirs) in [("whole", &pair[0]), ("joined", &pair[1])] {
            if ours != *theirs {
                let at = ours.iter().zip(theirs).position(|(l, r)| l != r).unwrap_or(0);
                let same = ours[at].bytes().zip(theirs[at].bytes()).take_while(|(l, r)| l == r);
                let same = ours[at].floor_char_boundary(same.count().saturating_sub(30));
                wrong.push(format!(
                    "seed {seed} {what} {:?} line {at}\n  ours   {:?}\n  xterm  {:?}",
                    case.conpty,
                    &ours[at][same..],
                    &theirs[at][same..]
                ));
            }
        }
    }
    eprintln!("compared {compared} sessions");
    assert!(compared > 3000);
    // What remains is state xterm.js keeps past its use, such as that the first
    // row continues one that is gone, when it surfaces within one step.
    assert!(
        wrong.len() < compared / 200,
        "{} differ\n{}",
        wrong.len(),
        wrong[..wrong.len().min(12)].join("\n")
    );
}

fn xterm(jobs: &[serde_json::Value]) -> Vec<Vec<String>> {
    let here = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let dir = testkit::folder().unwrap();
    let input = dir.path().join("jobs.json");
    std::fs::write(&input, serde_json::to_vec(jobs).unwrap()).unwrap();
    let output = std::process::Command::new("node")
        .arg(here.join("tests/xterm.cjs"))
        .arg(here.join("../../../renderer/package.json"))
        .arg(&input)
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    serde_json::from_slice(&output.stdout).unwrap()
}

/// The buffer is only reachable through a screen elsewhere.
#[test]
fn tab_stops_survive_a_wider_window() {
    let mut buffer = Buffer::new(20, 5, Some(10));
    buffer.fill(Cell::default());
    buffer.tabs[3] = true;
    buffer.resize(40, 5, true, false);
    let stops: Vec<_> = (0..40).filter(|x| buffer.tabs[*x]).collect();
    assert_eq!(stops, [0, 3, 8, 16, 24, 32]);
    assert_eq!((buffer.next_tab(38), buffer.previous_tab(8)), (39, 3));
}
