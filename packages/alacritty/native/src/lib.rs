//! napi-rs bridge for alacritty_terminal.
//!
//! Exposes a headless Alacritty terminal emulator to Node.js/Bun via N-API.
//! Each AlacrittyTerminal instance owns a `Term<EventProxy>` and processes
//! VT sequences synchronously.

use std::cell::RefCell;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::Once;
use std::sync::PoisonError;

use alacritty_terminal::event::{Event, EventListener, WindowSize};
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Column, Line, Point};
use alacritty_terminal::term::cell::Flags as CellFlags;
use alacritty_terminal::term::ClipboardType;
use alacritty_terminal::term::Term;
use alacritty_terminal::term::{Config, Osc52};
use alacritty_terminal::vte::ansi::{Color, NamedColor, Processor, Rgb};

use napi::bindgen_prelude::*;
use napi_derive::napi;

// ─── Event proxy ─────────────────────────────────────────

/// A colour query the engine raised: the colour index and the engine's own reply formatter.
type ColorRequest = (usize, Arc<dyn Fn(Rgb) -> String + Sync + Send + 'static>);
type ClipboardRequest = (
    ClipboardType,
    Arc<dyn Fn(&str) -> String + Sync + Send + 'static>,
);

/// Every query repeats the whole clipboard, so a few bytes of output could ask for any amount of reply. One feed is
/// answered up to this many bytes; a query beyond it gets no reply and is reported as an unhandled OSC 52.
const REPLY_LIMIT: usize = 8 << 20;

/// Every accepted clipboard write in order, and the place of the newest one for each selection.
#[derive(Default)]
struct ClipboardWrites {
    all: Vec<(ClipboardType, String)>,
    clipboard: Option<usize>,
    selection: Option<usize>,
}

impl ClipboardWrites {
    fn store(&mut self, selection: ClipboardType, text: String) {
        let place = Some(self.all.len());
        match selection {
            ClipboardType::Clipboard => self.clipboard = place,
            ClipboardType::Selection => self.selection = place,
        }
        self.all.push((selection, text));
    }

    /// The isolated clipboard starts empty; no OS clipboard is consulted.
    fn current(&self, selection: ClipboardType) -> &str {
        let place = match selection {
            ClipboardType::Clipboard => self.clipboard,
            ClipboardType::Selection => self.selection,
        };
        place.map_or("", |place| self.all[place].1.as_str())
    }
}

/// Captures terminal events (title changes, bell, PTY responses) for JS consumption.
#[derive(Clone)]
struct EventProxy {
    title: Arc<Mutex<String>>,
    bell_count: Arc<Mutex<u32>>,
    /// Every event the engine sent, by name and in the order the names first came.
    events: Arc<Mutex<Vec<JsEngineEvent>>>,
    response_buf: Arc<Mutex<Vec<u8>>>,
    color_requests: Arc<Mutex<Vec<ColorRequest>>>,
    clipboard_writes: Arc<Mutex<ClipboardWrites>>,
    clipboard_requests: Arc<Mutex<Vec<ClipboardRequest>>>,
    /// The text area at the declared cell size, or None when the caller declared none.
    window: Arc<Mutex<Option<WindowSize>>>,
}

impl EventProxy {
    fn new() -> Self {
        Self {
            title: Arc::new(Mutex::new(String::new())),
            bell_count: Arc::new(Mutex::new(0)),
            events: Arc::new(Mutex::new(Vec::new())),
            response_buf: Arc::new(Mutex::new(Vec::new())),
            color_requests: Arc::new(Mutex::new(Vec::new())),
            clipboard_writes: Arc::new(Mutex::new(ClipboardWrites::default())),
            clipboard_requests: Arc::new(Mutex::new(Vec::new())),
            window: Arc::new(Mutex::new(None)),
        }
    }
}

/// One kind of event the engine sent to its app, and how often. Its contents stay out.
#[napi(object)]
#[derive(Clone)]
pub struct JsEngineEvent {
    pub name: String,
    pub count: u32,
}

/// Takes a `Debug` text up to its first "(", so a long reply or clipboard text is never written out.
struct EventName(String);

impl std::fmt::Write for EventName {
    fn write_str(&mut self, text: &str) -> std::fmt::Result {
        match text.split_once('(') {
            Some((name, _)) => {
                self.0.push_str(name);
                Err(std::fmt::Error)
            }
            None => {
                self.0.push_str(text);
                Ok(())
            }
        }
    }
}

impl EventListener for EventProxy {
    fn send_event(&self, event: Event) {
        // The name comes from the engine, so an event this adapter has no use for, or doesn't know yet, is listed too.
        let mut name = EventName(String::new());
        let _ = std::fmt::Write::write_fmt(&mut name, format_args!("{event:?}"));
        let mut events = self.events.lock().unwrap_or_else(PoisonError::into_inner);
        match events.iter_mut().find(|held| held.name == name.0) {
            Some(held) => held.count = held.count.saturating_add(1),
            None => events.push(JsEngineEvent { name: name.0, count: 1 }),
        }
        drop(events);
        match event {
            Event::Title(t) => {
                if let Ok(mut title) = self.title.lock() {
                    *title = t;
                }
            }
            Event::ResetTitle => {
                if let Ok(mut title) = self.title.lock() {
                    title.clear();
                }
            }
            Event::Bell => {
                if let Ok(mut count) = self.bell_count.lock() {
                    *count += 1;
                }
            }
            Event::ClipboardStore(selection, text) => {
                self.clipboard_writes
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .store(selection, text);
            }
            Event::ClipboardLoad(selection, formatter) => {
                self.clipboard_requests
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .push((selection, formatter));
            }
            Event::PtyWrite(text) => {
                if let Ok(mut buf) = self.response_buf.lock() {
                    buf.extend_from_slice(text.as_bytes());
                }
            }
            // Term is mutably borrowed while it sends this, so feed() answers it after advance.
            Event::ColorRequest(index, formatter) => {
                if let Ok(mut requests) = self.color_requests.lock() {
                    requests.push((index, formatter));
                }
            }
            // CSI 14 t, through the engine's own formatter. With no declared cell size it gets no reply.
            Event::TextAreaSizeRequest(formatter) => {
                let window = self.window.lock().ok().and_then(|window| *window);
                if let Some(window) = window {
                    if let Ok(mut buf) = self.response_buf.lock() {
                        buf.extend_from_slice(formatter(window).as_bytes());
                    }
                }
            }
            _ => {}
        }
    }
}

// ─── Unhandled-sequence reports ──────────────────────────

/// One sequence the engine's own parser reported as unhandled (vte logs it at debug level).
#[napi(object)]
pub struct JsUnhandledSequence {
    pub kind: String,
    pub code: String,
}

thread_local! {
    /// The entries the logger collects during one feed() call; None when no feed is running on this thread.
    static CAPTURE: RefCell<Option<Vec<JsUnhandledSequence>>> = const { RefCell::new(None) };
}

/// Collects the debug records in which vte and alacritty_terminal say what they refuse (`refused`).
struct UnhandledLog;

impl log::Log for UnhandledLog {
    fn enabled(&self, metadata: &log::Metadata) -> bool {
        metadata.level() <= log::Level::Debug
    }

    fn log(&self, record: &log::Record) {
        if record.level() != log::Level::Debug {
            return;
        }
        let Some((kind, code)) = refused(&record.args().to_string()) else {
            return;
        };
        CAPTURE.with(|slot| {
            if let Some(sink) = slot.borrow_mut().as_mut() {
                sink.push(JsUnhandledSequence {
                    kind: kind.to_string(),
                    code,
                });
            }
        });
    }

    fn flush(&self) {}
}

static LOGGER: Once = Once::new();

/// 0 until the logger has been tried, 1 when it was installed and collected its canary, 2 when either failed.
static CANARY: AtomicU8 = AtomicU8::new(0);

/// The codes vte's `osc_dispatch` has an arm for (vte 0.15.0 ansi.rs 1362-1509). A bad parameter inside one of these
/// arms still calls `unhandled()`, so the code alone cannot say the engine does not know the sequence.
fn is_handled_osc(code: &str) -> bool {
    matches!(
        code,
        "0" | "2"
            | "4"
            | "8"
            | "10"
            | "11"
            | "12"
            | "22"
            | "50"
            | "52"
            | "104"
            | "110"
            | "111"
            | "112"
    )
}

/// Install the collector once per module. The CDylib has its own `log` instance, so no host logger is replaced.
fn install_unhandled_logger() {
    LOGGER.call_once(|| {
        let installed = log::set_boxed_logger(Box::new(UnhandledLog)).is_ok();
        if installed {
            log::set_max_level(log::LevelFilter::Debug);
        }
        // A changed log wording, or a logger that could not be installed, would leave every report empty and read as
        // "nothing unknown": feed a throwaway engine one refused sequence of each kind, and remember whether all came
        // back (#45555). The terminal paths throw instead of answering an empty list when this fails.
        CANARY.store(
            if installed && canary_collects() { 1 } else { 2 },
            Ordering::Relaxed,
        );
    });
}

/// True when an OSC, a CSI and an attribute a throwaway engine refuses all reach the collector through its own log.
fn canary_collects() -> bool {
    let proxy = EventProxy::new();
    let size = TermSize { cols: 1, rows: 1 };
    let mut term = Term::new(Config::default(), &size, proxy);
    let mut processor: Processor = Processor::new();
    let previous = CAPTURE.with(|slot| slot.borrow_mut().replace(Vec::new()));
    for byte in b"\x1b]1234567;canary\x07\x1b[12345 ~\x1b[5m" {
        processor.advance(&mut term, &[*byte]);
    }
    let collected = CAPTURE
        .with(|slot| slot.borrow_mut().take())
        .unwrap_or_default();
    CAPTURE.with(|slot| *slot.borrow_mut() = previous);
    collected.iter().map(|entry| entry.code.as_str()).eq(["1234567", " 12345~", "5m"])
}

/// What a debug record says the engine refused, as (kind, code). None for every other record.
fn refused(message: &str) -> Option<(&'static str, String)> {
    if let Some(code) = parse_unhandled_osc(message) {
        // vte calls its unhandled() from inside the arms for these codes too (a bad parameter, say OSC 10;notacolor),
        // and a code the engine dispatches is not unknown to it. Only a code outside every arm may be reported (#45555).
        return (!is_handled_osc(&code)).then_some(("osc", code));
    }
    // vte passes these three attributes on, and alacritty_terminal keeps none of them.
    let attribute = match message {
        "Term got unhandled attr: BlinkSlow" => "5m",
        "Term got unhandled attr: BlinkFast" => "6m",
        "Term got unhandled attr: CancelBlink" => "25m",
        _ => return parse_unhandled_csi(message).map(|code| ("csi", code)),
    };
    Some(("csi", attribute.to_string()))
}

/// `[Unhandled CSI] action='x', params=[2], intermediates=[42]` -> "*2x": intermediates, parameters, final byte, as the
/// libvterm and vt100-rust adapters write it. The parameters stay in: vte also refuses a command it knows for one of
/// them, and then exactly that one is named.
fn parse_unhandled_csi(message: &str) -> Option<String> {
    let rest = message.strip_prefix("[Unhandled CSI] action='")?;
    let (action, rest) = rest.split_once("', params=[")?;
    let (params, intermediates) = rest.split_once("], intermediates=[")?;
    let mut code = String::new();
    for byte in intermediates.strip_suffix(']')?.split(", ").filter(|byte| !byte.is_empty()) {
        code.push(char::from(byte.parse::<u8>().ok()?));
    }
    code.push_str(params);
    code.push_str(action);
    Some(code)
}

/// `[unhandled osc_dispatch]: [['7','1','0'],[],] at line 1341` -> "710".
fn parse_unhandled_osc(message: &str) -> Option<String> {
    let rest = message.strip_prefix("[unhandled osc_dispatch]: [[")?;
    let end = rest.find(']')?;
    let code: String = rest[..end]
        .chars()
        .filter(|ch| ch.is_ascii_digit())
        .collect();
    (!code.is_empty()).then_some(code)
}

/// The text area of `cols` x `rows` cells at the declared cell size, or None when none is declared (the backend's
/// declaredPixelGeometry refuses a half declaration before it reaches here). Refuses a size the engine's WindowSize
/// cannot hold: its fields are u16 and its CSI 14 t formatter multiplies them in u16, which wraps in a release build.
fn declared_window(
    cols: u32,
    rows: u32,
    cell_width: Option<u32>,
    cell_height: Option<u32>,
) -> Result<Option<WindowSize>> {
    let Some((cell_width, cell_height)) = cell_width.zip(cell_height) else {
        return Ok(None);
    };
    for (key, cell, axis, count) in [
        ("cellWidth", cell_width, "cols", cols),
        ("cellHeight", cell_height, "rows", rows),
    ] {
        let pixels = u64::from(cell) * u64::from(count);
        if cell > u32::from(u16::MAX) || count > u32::from(u16::MAX) || pixels > u64::from(u16::MAX) {
            return Err(Error::from_reason(format!(
                "alacritty backend: pixelGeometry.{key} {cell} x {axis} {count} = {pixels} pixels exceeds 65535, the largest text area alacritty_terminal can report"
            )));
        }
    }
    Ok(Some(WindowSize {
        num_lines: rows as u16,
        num_cols: cols as u16,
        cell_width: cell_width as u16,
        cell_height: cell_height as u16,
    }))
}

// ─── JS-visible cell data ────────────────────────────────

#[napi(object, use_nullable = true)]
pub struct JsCell {
    pub text: String,
    /// Foreground RGB as [r, g, b] or null for default
    pub fg: Option<Vec<u8>>,
    /// Background RGB as [r, g, b] or null for default
    pub bg: Option<Vec<u8>>,
    pub bold: bool,
    pub faint: bool,
    pub italic: bool,
    /// "none" | "single" | "double" | "curly" | "dotted" | "dashed"
    pub underline: String,
    /// Underline RGB as [r, g, b] or null for default
    pub underline_color: Option<Vec<u8>>,
    pub strikethrough: bool,
    pub inverse: bool,
    pub hidden: bool,
    pub wide: bool,
    pub hyperlink: Option<String>,
}

#[napi(object)]
pub struct JsClipboardWrite {
    pub selector: String,
    pub text: String,
}

#[napi(object)]
pub struct JsCursor {
    pub x: u32,
    pub y: u32,
    pub visible: bool,
    /// "block" | "underline" | "beam"
    pub style: String,
}

// ─── Color conversion helpers ────────────────────────────

/// Standard 16-color ANSI palette (same as xterm defaults).
const ANSI_16: [(u8, u8, u8); 16] = [
    (0x00, 0x00, 0x00), // 0  Black
    (0x80, 0x00, 0x00), // 1  Red
    (0x00, 0x80, 0x00), // 2  Green
    (0x80, 0x80, 0x00), // 3  Yellow
    (0x00, 0x00, 0x80), // 4  Blue
    (0x80, 0x00, 0x80), // 5  Magenta
    (0x00, 0x80, 0x80), // 6  Cyan
    (0xc0, 0xc0, 0xc0), // 7  White
    (0x80, 0x80, 0x80), // 8  Bright Black
    (0xff, 0x00, 0x00), // 9  Bright Red
    (0x00, 0xff, 0x00), // 10 Bright Green
    (0xff, 0xff, 0x00), // 11 Bright Yellow
    (0x00, 0x00, 0xff), // 12 Bright Blue
    (0xff, 0x00, 0xff), // 13 Bright Magenta
    (0x00, 0xff, 0xff), // 14 Bright Cyan
    (0xff, 0xff, 0xff), // 15 Bright White
];

fn palette_256(index: u8) -> (u8, u8, u8) {
    let i = index as usize;
    if i < 16 {
        return ANSI_16[i];
    }
    if i < 232 {
        // 6x6x6 color cube
        let idx = i - 16;
        let levels: [u8; 6] = [0x00, 0x5f, 0x87, 0xaf, 0xd7, 0xff];
        let r = levels[idx / 36];
        let g = levels[(idx / 6) % 6];
        let b = levels[idx % 6];
        return (r, g, b);
    }
    // Grayscale ramp 232-255
    let v = 8 + (i - 232) as u8 * 10;
    (v, v, v)
}

/// The 256-palette slot a named color reads back as, or None for the terminal defaults.
///
/// `NamedColor` discriminants jump to 256 at `Foreground`, so a `named as u8` cast wraps
/// `Foreground` to 0 (Black) and `Background` to 1 (Red): comparing the cast value against the
/// defaults made named black and red read back as the default (terminfo #30703). Dim variants read as
/// their base color; the DIM flag carries the intensity.
fn named_color_index(named: NamedColor) -> Option<u8> {
    match named {
        NamedColor::Black | NamedColor::DimBlack => Some(0),
        NamedColor::Red | NamedColor::DimRed => Some(1),
        NamedColor::Green | NamedColor::DimGreen => Some(2),
        NamedColor::Yellow | NamedColor::DimYellow => Some(3),
        NamedColor::Blue | NamedColor::DimBlue => Some(4),
        NamedColor::Magenta | NamedColor::DimMagenta => Some(5),
        NamedColor::Cyan | NamedColor::DimCyan => Some(6),
        NamedColor::White | NamedColor::DimWhite => Some(7),
        NamedColor::BrightBlack => Some(8),
        NamedColor::BrightRed => Some(9),
        NamedColor::BrightGreen => Some(10),
        NamedColor::BrightYellow => Some(11),
        NamedColor::BrightBlue => Some(12),
        NamedColor::BrightMagenta => Some(13),
        NamedColor::BrightCyan => Some(14),
        NamedColor::BrightWhite => Some(15),
        NamedColor::Foreground
        | NamedColor::Background
        | NamedColor::Cursor
        | NamedColor::BrightForeground
        | NamedColor::DimForeground => None,
    }
}

fn color_to_rgb(color: &Color, colors: &alacritty_terminal::term::color::Colors) -> Option<Vec<u8>> {
    match color {
        Color::Spec(rgb) => Some(vec![rgb.r, rgb.g, rgb.b]),
        Color::Indexed(idx) => {
            let (r, g, b) = colors[*idx as usize]
                .map(|rgb| (rgb.r, rgb.g, rgb.b))
                .unwrap_or_else(|| palette_256(*idx));
            Some(vec![r, g, b])
        }
        Color::Named(named) => named_color_index(*named).map(|idx| {
            let (r, g, b) = colors[idx as usize]
                .map(|rgb| (rgb.r, rgb.g, rgb.b))
                .unwrap_or_else(|| palette_256(idx));
            vec![r, g, b]
        }),
    }
}

fn underline_style(flags: CellFlags) -> &'static str {
    if flags.contains(CellFlags::UNDERCURL) {
        "curly"
    } else if flags.contains(CellFlags::DOUBLE_UNDERLINE) {
        "double"
    } else if flags.contains(CellFlags::DOTTED_UNDERLINE) {
        "dotted"
    } else if flags.contains(CellFlags::DASHED_UNDERLINE) {
        "dashed"
    } else if flags.contains(CellFlags::UNDERLINE) {
        "single"
    } else {
        "none"
    }
}

// ─── SizeInfo helper ─────────────────────────────────────

/// Minimal Dimensions implementation for Term construction.
struct TermSize {
    cols: usize,
    rows: usize,
}

impl Dimensions for TermSize {
    fn total_lines(&self) -> usize {
        self.rows
    }

    fn screen_lines(&self) -> usize {
        self.rows
    }

    fn columns(&self) -> usize {
        self.cols
    }
}

// ─── Main napi class ────────────────────────────────────

#[napi]
pub struct AlacrittyTerminal {
    term: Option<Term<EventProxy>>,
    proxy: EventProxy,
    processor: Processor,
    cols: usize,
    rows: usize,
    cell_width: Option<u32>,
    cell_height: Option<u32>,
    osc52: Osc52,
    unhandled: Vec<JsUnhandledSequence>,
}

#[napi]
pub const HONORS_AS_SHIPPED: bool = true;

#[napi]
impl AlacrittyTerminal {
    #[napi(constructor)]
    pub fn new(
        cols: u32,
        rows: u32,
        scrollback_limit: Option<u32>,
        cell_width: Option<u32>,
        cell_height: Option<u32>,
        as_shipped: Option<bool>,
    ) -> Result<Self> {
        install_unhandled_logger();
        let window = declared_window(cols, rows, cell_width, cell_height)?;
        let proxy = EventProxy::new();
        if let Ok(mut slot) = proxy.window.lock() {
            *slot = window;
        }
        let mut config = Config::default();
        config.scrolling_history = scrollback_limit.unwrap_or(1000) as usize;
        if as_shipped != Some(true) {
            config.osc52 = Osc52::CopyPaste;
            config.kitty_keyboard = true;
        }
        let osc52 = config.osc52;

        let size = TermSize {
            cols: cols as usize,
            rows: rows as usize,
        };

        let term = Term::new(config, &size, proxy.clone());

        Ok(Self {
            term: Some(term),
            proxy,
            processor: Processor::new(),
            cols: cols as usize,
            rows: rows as usize,
            cell_width,
            cell_height,
            osc52,
            unhandled: Vec::new(),
        })
    }

    /// Feed raw bytes (VT sequences) into the terminal.
    #[napi]
    pub fn feed(&mut self, data: Buffer) {
        install_unhandled_logger();
        CAPTURE.with(|slot| *slot.borrow_mut() = Some(Vec::new()));
        if let Some(ref mut term) = self.term {
            for byte in data.as_ref() {
                self.processor.advance(term, &[*byte]);
                // Answer colour queries in stream order with the engine's colour and formatter.
                // An unset colour (None, "the embedder's default") gets no reply.
                if let Ok(mut requests) = self.proxy.color_requests.lock() {
                    for (index, formatter) in requests.drain(..) {
                        if let Some(rgb) = term.colors()[index] {
                            if let Ok(mut buf) = self.proxy.response_buf.lock() {
                                buf.extend_from_slice(formatter(rgb).as_bytes());
                            }
                        }
                    }
                }
                // Read the last preceding write for this selection, before the next byte can replace it.
                let mut requests = self
                    .proxy
                    .clipboard_requests
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner);
                if !requests.is_empty() {
                    let writes = self
                        .proxy
                        .clipboard_writes
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner);
                    let mut buf = self
                        .proxy
                        .response_buf
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner);
                    for (selection, formatter) in requests.drain(..) {
                        let text = writes.current(selection);
                        if buf.len() + text.len() / 3 * 4 <= REPLY_LIMIT {
                            buf.extend_from_slice(formatter(text).as_bytes());
                        } else {
                            CAPTURE.with(|slot| {
                                if let Some(entries) = slot.borrow_mut().as_mut() {
                                    entries.push(JsUnhandledSequence {
                                        kind: "osc".to_string(),
                                        code: "52".to_string(),
                                    });
                                }
                            });
                        }
                    }
                }
            }
        }
        let collected = CAPTURE
            .with(|slot| slot.borrow_mut().take())
            .unwrap_or_default();
        for entry in collected {
            // One entry per code: a terminal that receives the same unknown OSC repeatedly still reports it once.
            if !self.unhandled.iter().any(|held| held.code == entry.code) {
                self.unhandled.push(entry);
            }
        }
    }

    /// Resize the terminal grid. The declared cell size stays, so the text area follows; a text area the engine
    /// cannot hold is refused and the terminal keeps its size.
    #[napi]
    pub fn resize(&mut self, cols: u32, rows: u32) -> Result<()> {
        let window = declared_window(cols, rows, self.cell_width, self.cell_height)?;
        if let Some(ref mut term) = self.term {
            self.cols = cols as usize;
            self.rows = rows as usize;
            let size = TermSize {
                cols: self.cols,
                rows: self.rows,
            };
            term.resize(size);
            if let Ok(mut slot) = self.proxy.window.lock() {
                *slot = window;
            }
        }
        Ok(())
    }

    /// Get full text content (scrollback + screen).
    #[napi]
    pub fn get_text(&self) -> String {
        let term = match &self.term {
            Some(t) => t,
            None => return String::new(),
        };

        let grid = term.grid();
        let total = grid.total_lines();
        let screen = grid.screen_lines();
        let cols = grid.columns();
        let mut lines = Vec::with_capacity(total);

        for line_idx in 0..total {
            // Grid lines: 0 = topmost scrollback, total-1 = bottom of screen
            let line = Line(-(total as i32 - screen as i32) + line_idx as i32);
            let mut text = String::with_capacity(cols);
            for col in 0..cols {
                let point = Point::new(line, Column(col));
                let cell = &grid[point];
                if cell.flags.contains(CellFlags::WIDE_CHAR_SPACER) {
                    continue;
                }
                let c = cell.c;
                if c == '\0' || c == ' ' {
                    text.push(' ');
                } else {
                    text.push(c);
                    // Append zero-width characters
                    if let Some(zerowidths) = cell.zerowidth() {
                        for &zw in zerowidths {
                            text.push(zw);
                        }
                    }
                }
            }
            lines.push(text.trim_end().to_string());
        }

        lines.join("\n")
    }

    /// Get text from a rectangular region using absolute retained-buffer rows.
    #[napi]
    pub fn get_text_range(
        &self,
        start_row: u32,
        start_col: u32,
        end_row: u32,
        end_col: u32,
    ) -> Result<String> {
        let term = match &self.term {
            Some(t) => t,
            None => return Err(Error::from_reason("Alacritty terminal has been destroyed")),
        };

        let grid = term.grid();
        let cols = grid.columns();
        let total = grid.total_lines();
        if start_row as usize >= total || end_row as usize >= total {
            return Err(Error::from_reason(format!(
                "Buffer rows {start_row}..={end_row} are outside retained rows 0..{total}"
            )));
        }
        let history = grid.history_size() as i32;
        let mut parts = Vec::new();

        for row in start_row..=end_row {
            let line = Line(row as i32 - history);
            let col_start = if row == start_row {
                start_col as usize
            } else {
                0
            };
            let col_end = if row == end_row {
                (end_col as usize).min(cols)
            } else {
                cols
            };

            let mut text = String::new();
            for col in col_start..col_end {
                let point = Point::new(line, Column(col));
                let cell = &grid[point];
                if cell.flags.contains(CellFlags::WIDE_CHAR_SPACER) {
                    continue;
                }
                let c = cell.c;
                if c == '\0' {
                    text.push(' ');
                } else {
                    text.push(c);
                    if let Some(zerowidths) = cell.zerowidth() {
                        for &zw in zerowidths {
                            text.push(zw);
                        }
                    }
                }
            }
            parts.push(text.trim_end().to_string());
        }

        Ok(parts.join("\n"))
    }

    /// Get a single cell at an absolute retained-buffer row and column.
    #[napi]
    pub fn get_cell(&self, row: u32, col: u32) -> Result<JsCell> {
        let term = match &self.term {
            Some(t) => t,
            None => return Err(Error::from_reason("Alacritty terminal has been destroyed")),
        };

        let grid = term.grid();
        if row as usize >= grid.total_lines() || col as usize >= grid.columns() {
            return Err(Error::from_reason(format!(
                "Buffer cell ({row}, {col}) is outside retained rows 0..{} and columns 0..{}",
                grid.total_lines(),
                grid.columns()
            )));
        }
        let point = Point::new(Line(row as i32 - grid.history_size() as i32), Column(col as usize));
        let cell = &grid[point];
        let flags = cell.flags;

        let mut text = String::new();
        let c = cell.c;
        if c != '\0' {
            text.push(c);
            if let Some(zerowidths) = cell.zerowidth() {
                for &zw in zerowidths {
                    text.push(zw);
                }
            }
        }

        let colors = term.colors();
        Ok(JsCell {
            text,
            fg: color_to_rgb(&cell.fg, colors),
            bg: color_to_rgb(&cell.bg, colors),
            bold: flags.contains(CellFlags::BOLD),
            faint: flags.contains(CellFlags::DIM),
            italic: flags.contains(CellFlags::ITALIC),
            underline: underline_style(flags).to_string(),
            underline_color: cell
                .underline_color()
                .as_ref()
                .and_then(|c| color_to_rgb(c, colors)),
            strikethrough: flags.contains(CellFlags::STRIKEOUT),
            inverse: flags.contains(CellFlags::INVERSE),
            hidden: flags.contains(CellFlags::HIDDEN),
            wide: flags.contains(CellFlags::WIDE_CHAR),
            hyperlink: cell.hyperlink().map(|hyperlink| hyperlink.uri().to_owned()),
        })
    }

    /// Get all cells in a row as an array.
    #[napi]
    pub fn get_line(&self, row: u32) -> Result<Vec<JsCell>> {
        let mut cells = Vec::with_capacity(self.cols);
        for col in 0..self.cols as u32 {
            cells.push(self.get_cell(row, col)?);
        }
        Ok(cells)
    }

    /// Get all retained-buffer rows, from the oldest history through the active screen.
    #[napi]
    pub fn get_lines(&self) -> Result<Vec<Vec<JsCell>>> {
        let term = self
            .term
            .as_ref()
            .ok_or_else(|| Error::from_reason("Alacritty terminal has been destroyed"))?;
        let total = term.grid().total_lines();
        let mut rows = Vec::with_capacity(total);
        for row in 0..total as u32 {
            rows.push(self.get_line(row)?);
        }
        Ok(rows)
    }

    /// Get cursor position and state.
    #[napi]
    pub fn get_cursor(&self) -> JsCursor {
        let term = match &self.term {
            Some(t) => t,
            None => {
                return JsCursor {
                    x: 0,
                    y: 0,
                    visible: true,
                    style: "block".to_string(),
                };
            }
        };

        let cursor = term.grid().cursor.clone();
        let style = match term.cursor_style().shape {
            alacritty_terminal::vte::ansi::CursorShape::Block => "block",
            alacritty_terminal::vte::ansi::CursorShape::Underline => "underline",
            alacritty_terminal::vte::ansi::CursorShape::Beam => "beam",
            _ => "block",
        };

        // Check DECTCEM (cursor visible mode)
        let visible = term
            .mode()
            .contains(alacritty_terminal::term::TermMode::SHOW_CURSOR);

        JsCursor {
            x: cursor.point.column.0 as u32,
            y: cursor.point.line.0 as u32,
            visible,
            style: style.to_string(),
        }
    }

    /// Check terminal mode by name. Returns None when the mode is not exposed
    /// on alacritty_terminal's TermMode bitflags (e.g. reverseVideo or unknown modes).
    #[napi]
    pub fn get_mode(&self, mode: String) -> Option<bool> {
        let term = self.term.as_ref()?;
        let term_mode = term.mode();

        match mode.as_str() {
            "altScreen" => Some(term_mode.contains(alacritty_terminal::term::TermMode::ALT_SCREEN)),
            "cursorVisible" => {
                Some(term_mode.contains(alacritty_terminal::term::TermMode::SHOW_CURSOR))
            }
            "bracketedPaste" => {
                Some(term_mode.contains(alacritty_terminal::term::TermMode::BRACKETED_PASTE))
            }
            "applicationCursor" => {
                Some(term_mode.contains(alacritty_terminal::term::TermMode::APP_CURSOR))
            }
            "applicationKeypad" => {
                Some(term_mode.contains(alacritty_terminal::term::TermMode::APP_KEYPAD))
            }
            "altScroll" => {
                Some(term_mode.contains(alacritty_terminal::term::TermMode::ALTERNATE_SCROLL))
            }
            "autoWrap" => Some(term_mode.contains(alacritty_terminal::term::TermMode::LINE_WRAP)),
            "mouseTracking" => Some(
                term_mode.intersects(
                    alacritty_terminal::term::TermMode::MOUSE_REPORT_CLICK
                        | alacritty_terminal::term::TermMode::MOUSE_DRAG
                        | alacritty_terminal::term::TermMode::MOUSE_MOTION
                        | alacritty_terminal::term::TermMode::MOUSE_MODE,
                ),
            ),
            "focusTracking" => {
                Some(term_mode.contains(alacritty_terminal::term::TermMode::FOCUS_IN_OUT))
            }
            "originMode" => Some(term_mode.contains(alacritty_terminal::term::TermMode::ORIGIN)),
            "insertMode" => Some(term_mode.contains(alacritty_terminal::term::TermMode::INSERT)),
            "reverseVideo" => {
                // alacritty_terminal tracks SGR reverse per-cell, not as a global TermMode
                None
            }
            _ => None,
        }
    }

    /// Drain pending terminal response bytes (DA1/DA2, DSR, DECRPM, window ops).
    #[napi]
    pub fn read_response(&self) -> Option<Buffer> {
        let mut buf = self.proxy.response_buf.lock().ok()?;
        if buf.is_empty() {
            None
        } else {
            let bytes = std::mem::take(&mut *buf);
            Some(Buffer::from(bytes))
        }
    }

    #[napi]
    pub fn get_clipboard_control(&self) -> String {
        format!("osc52={:?}", self.osc52)
    }

    /// Every event the engine sent to its app since the start: what a command leaves out here, the app never hears.
    #[napi]
    pub fn get_engine_events(&self) -> Vec<JsEngineEvent> {
        self.proxy.events.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    /// Every OSC and CSI the engine itself reported unhandled, in feed order, each code once. Throws when the
    /// collector's canary did not come back: an empty list would otherwise read as "nothing unknown" (#45555).
    #[napi]
    pub fn get_unhandled_sequences(&self) -> Result<Vec<JsUnhandledSequence>> {
        if CANARY.load(Ordering::Relaxed) == 2 {
            return Err(Error::from_reason(
                "alacritty backend: the unhandled-sequence log collector was not installed or its canary was not collected",
            ));
        }
        Ok(self
            .unhandled
            .iter()
            .map(|entry| JsUnhandledSequence {
                kind: entry.kind.clone(),
                code: entry.code.clone(),
            })
            .collect())
    }

    #[napi]
    pub fn get_clipboard_writes(&self) -> Result<Vec<JsClipboardWrite>> {
        let writes = self.proxy.clipboard_writes.lock().map_err(|error| {
            Error::from_reason(format!(
                "Failed to lock Alacritty clipboard writes: {error}"
            ))
        })?;
        Ok(writes
            .all
            .iter()
            .map(|(selection, text)| JsClipboardWrite {
                selector: match selection {
                    ClipboardType::Clipboard => "c",
                    ClipboardType::Selection => "p",
                }
                .to_owned(),
                text: text.clone(),
            })
            .collect())
    }

    /// Get the terminal title (set via OSC 0/2).
    #[napi]
    pub fn get_title(&self) -> String {
        self.proxy
            .title
            .lock()
            .map(|t| t.clone())
            .unwrap_or_default()
    }

    /// Get scrollback state.
    #[napi]
    pub fn get_scrollback(&self) -> Vec<u32> {
        let term = match &self.term {
            Some(t) => t,
            None => return vec![0, 0, 0],
        };

        let grid = term.grid();
        let display_offset = grid.display_offset() as u32;
        let total_lines = grid.total_lines() as u32;
        let screen_lines = grid.screen_lines() as u32;

        // Return [viewportOffset, totalLines, screenLines]
        vec![display_offset, total_lines, screen_lines]
    }

    /// Scroll the viewport by delta lines (positive = down/towards recent).
    #[napi]
    pub fn scroll_viewport(&mut self, delta: i32) {
        if let Some(ref mut term) = self.term {
            use alacritty_terminal::grid::Scroll;
            if delta > 0 {
                term.scroll_display(Scroll::Delta(delta));
            } else if delta < 0 {
                term.scroll_display(Scroll::Delta(delta));
            }
        }
    }

    /// Clean up the terminal.
    #[napi]
    pub fn destroy(&mut self) {
        self.term = None;
    }
}
