#!/usr/bin/env python3
"""
Kitty VT parser bridge for termless.

Runs inside kitty's Python environment (kitty +runpy) and provides
a JSON-RPC interface over stdin/stdout. Each line of stdin is a JSON
command; each line of stdout is a JSON response.

Commands:
  init       {cols, rows, scrollbackLimit, cellWidth?, cellHeight?}  -> {ok: true}
  feed       {data: base64}                 -> {ok: true}
  resize     {cols, rows}                   -> {ok: true}
  reset      {}                             -> {ok: true}
  scroll     {delta}                        -> {ok: true}
  snapshot   {}                             -> snapshot (full terminal state)
  quit       {}                             -> {ok: true, quit: true}

A snapshot contains the full terminal state:
  {
    cells: [[{text, hyperlink, fg, bg, bold, dim, italic, underline, strikethrough, inverse, wide}, ...], ...],
    cursor: {x, y, visible, style},
    title: string,
    modes: {altScreen, bracketedPaste, applicationCursor, autoWrap, ...},
    scrollback: {viewportOffset, totalLines, screenLines},
    text: string
  }

Color format:
  null = default color
  [r, g, b] = RGB truecolor or resolved indexed color
"""

import kitty.fast_data_types as native

import base64
import hashlib
import json
import platform
import sys
import sysconfig
import traceback
from collections import deque
from pathlib import Path

from kitty.clipboard import Clipboard, ClipboardRequestManager, ClipboardType
from kitty.constants import version as KITTY_VERSION
from kitty.fast_data_types import Screen, get_boss, get_options, set_boss, set_options
from kitty.notifications import DesktopIntegration, NotificationManager, PayloadType
from kitty.options.types import defaults
from kitty.program_status import ProgramStatus
from kitty.progress import Progress

# The headless window's one non-default option: kitty's own clipboard_control values with the read permission a human
# would grant at kitty's default read-clipboard-ask / read-primary-ask prompt supplied up front, so an OSC 52 read
# answers through kitty's own request manager instead of waiting on a prompt nobody can answer. Reported in every
# snapshot's clipboard.control so a consumer records the supplied host input from the engine, not from this comment.
HEADLESS_CLIPBOARD_CONTROL = ("write-clipboard", "write-primary", "read-clipboard", "read-primary")
from kitty.window import Window

# kitty's C Screen prints an exception raised inside a Window callback through sys.excepthook and replays on, so a reply
# the callback never sent would read as the engine's silence. Record each one; the feed that raised it fails loud.
callback_errors = []
sys.excepthook = lambda kind, value, tb: callback_errors.append("".join(traceback.format_exception(kind, value, tb)))

# Standard 16-color ANSI palette (xterm defaults)
ANSI_16 = [
    (0x00, 0x00, 0x00),  # 0  Black
    (0x80, 0x00, 0x00),  # 1  Red
    (0x00, 0x80, 0x00),  # 2  Green
    (0x80, 0x80, 0x00),  # 3  Yellow
    (0x00, 0x00, 0x80),  # 4  Blue
    (0x80, 0x00, 0x80),  # 5  Magenta
    (0x00, 0x80, 0x80),  # 6  Cyan
    (0xC0, 0xC0, 0xC0),  # 7  White
    (0x80, 0x80, 0x80),  # 8  Bright Black
    (0xFF, 0x00, 0x00),  # 9  Bright Red
    (0x00, 0xFF, 0x00),  # 10 Bright Green
    (0xFF, 0xFF, 0x00),  # 11 Bright Yellow
    (0x00, 0x00, 0xFF),  # 12 Bright Blue
    (0xFF, 0x00, 0xFF),  # 13 Bright Magenta
    (0x00, 0xFF, 0xFF),  # 14 Bright Cyan
    (0xFF, 0xFF, 0xFF),  # 15 Bright White
]


def palette_256(index):
    """Resolve a 256-color index to RGB."""
    if index < 16:
        return ANSI_16[index]
    if index < 232:
        idx = index - 16
        levels = [0x00, 0x5F, 0x87, 0xAF, 0xD7, 0xFF]
        r = levels[idx // 36]
        g = levels[(idx // 6) % 6]
        b = levels[idx % 6]
        return (r, g, b)
    # Grayscale ramp 232-255
    v = 8 + (index - 232) * 10
    return (v, v, v)


def decode_color(val):
    """Decode kitty's internal color_type to [r, g, b] or None via the engine's live ColorProfile."""
    if val == 0:
        return None  # default color
    color = screen.color_profile.as_color(int(val) & 0xFFFFFFFF)
    if color is None:
        return None
    return [color.red, color.green, color.blue]


def decode_underline(decoration):
    """Convert kitty decoration value to underline style string."""
    # From kitty's cursor.h: 0=none, 1=single, 2=double, 3=curly, 4=dotted, 5=dashed
    return {
        0: "none", 1: "single", 2: "double", 3: "curly",
        4: "dotted", 5: "dashed",
    }.get(decoration, "none")


def decode_cursor_shape(shape):
    """Convert kitty cursor shape to style string."""
    # From data-types.h: CURSOR_BLOCK=1, CURSOR_BEAM=2, CURSOR_UNDERLINE=3
    return {0: "block", 1: "block", 2: "beam", 3: "underline"}.get(shape, "block")


class HeadlessClipboard(Clipboard):
    """kitty's Clipboard with only the GLFW system clipboard replaced by this process's memory.

    Clipboard.set_mime keeps the data, then hands its types to GLFW (set_clipboard_data_types) and get_mime reads back
    through GLFW (get_clipboard_mime); neither exists headless. Everything above them, including clipboard_control
    permission and the OSC 52 encoding, stays kitty's own. Each commit is retained for getClipboardState.
    """

    def __init__(self, clipboard_type, selector):
        super().__init__(clipboard_type)
        self.selector = selector
        self.writes = []

    def set_mime(self, data):
        if self.enabled and isinstance(data, dict):
            self.data = dict(data)
            text = self._read("text/plain")
            if text is not None:
                self.writes.append({
                    "selector": self.selector,
                    "payload": base64.b64encode(text).decode("ascii"),
                    "text": text.decode("utf-8", "replace"),
                })

    def get_mime(self, mime, output):
        if self.enabled:
            data = self._read(mime)
            if data:
                output(data)

    def get_available_mime_types_for_paste(self):
        return tuple(self.data) if self.enabled else ()

    def _read(self, mime):
        value = self.data.get(mime)
        if value is None or isinstance(value, bytes):
            return value
        chunker = value()  # kitty DataType: a creator returning a chunk reader that ends with b""
        parts = []
        while chunk := chunker():
            parts.append(chunk)
        return b"".join(parts)


class HeadlessBoss:
    """Host context for reproduced Window callbacks, without desktop notification effects."""

    def __init__(self, window):
        self.window = window
        self.window_id_map = {window.id: window}
        self.active_window = window
        # Kitty's protocol base supplies its own capability response without starting a desktop/GLFW integration.
        integration = DesktopIntegration(None)
        self.notification_manager = NotificationManager(desktop_integration=integration)
        integration.notification_manager = self.notification_manager
        self.clipboard = HeadlessClipboard(ClipboardType.clipboard, "c")
        self.primary_selection = HeadlessClipboard(ClipboardType.primary_selection, "p")

    def default_bg_changed_for(self, window_id, via_escape_code=False):
        pass

    def is_ok_to_read_image_path(self, *args):
        """kitty asks before it reads a picture's data from a file, or from a temporary file, which it then deletes.
        A program's output must not reach this machine's files: always no, and kitty answers the program with an error."""
        return False

    def confirm(self, *args, **kwargs):
        """kitty asks a human before a program reads the clipboard (default read-clipboard-ask). That consent is host
        input, not a callback this bridge failed to reproduce: record the prompt by name and answer nothing, so kitty's
        request stays pending exactly as it does while a human has not decided."""
        self._record_prompt("confirm")

    def choose(self, *args, **kwargs):
        """The OSC 5522 password permission prompt (Allow/Always/Deny/Ban); recorded like confirm, never answered."""
        self._record_prompt("choose")

    def _record_prompt(self, name):
        prompt = {"name": name}
        pending = self.window.clipboard_request_manager.currently_asking_permission_for
        if pending is not None and pending.human_name:
            prompt["humanName"] = pending.human_name
        self.window.prompts.append(prompt)

    def clipboard_writes(self):
        return self.clipboard.writes + self.primary_selection.writes


class ReportedProgress(Progress):
    """kitty's own Progress store. `reported` turns True only after kitty's real update returns, so a 9;4 kitty
    rejects as malformed (Window.desktop_notify:1389-1391 logs and returns before update) leaves it False."""

    reported = False

    def update(self, *args):
        Progress.update(self, *args)
        self.reported = True


class Callbacks:
    """The headless Screen's window.

    Every Screen -> Window callback that can write to the child runs kitty's own Window method
    unchanged; any callback without a method here is recorded in `unreproduced`, never answered.
    """

    # Reply-bearing Window methods, reproduced unchanged; they read self.screen, self.id and self.os_window_id.
    on_da1 = Window.on_da1
    report_color = Window.report_color
    set_dynamic_color = Window.set_dynamic_color
    set_color_table_color = Window.set_color_table_color
    request_capabilities = Window.request_capabilities
    color_control = Window.color_control
    report_color_scheme_preference = Window.report_color_scheme_preference
    is_dark = Window.is_dark
    # OSC 52 and OSC 5522: kitty's own request manager under its default clipboard_control option.
    clipboard_control = Window.clipboard_control
    # OSC 7501: kitty's own status store answers the detection question.
    program_status_report = Window.program_status_report
    destroyed = False

    def refresh(self, reload_all_gpu_data=False):
        """kitty's Window.refresh marks the screen dirty, then wakes the host I/O and main loops to redraw; it writes no
        child bytes. The headless replay has neither loop (waking the main loop without one segfaults), so only the mark."""
        self.screen.mark_as_dirty()

    def __init__(self):
        self.screen = None
        self.id = 0  # The Screen is created with window_id 0.
        self.os_window_id = 0
        self.wtcbuf = b""
        self.title = ""
        self.icon_label = ""
        self.title_stack = deque(maxlen=10)
        self.responses = b""  # Accumulated DA1/DA2/DSR response data
        self.shared_memory_pictures = SharedMemoryPictures()
        self.unreproduced = []  # Callback names this feed reached that the bridge does not reproduce
        self.prompts = []  # Permission prompts kitty raised for a human; host input, never answered
        self.cmd_output_markings = []  # Exact positional native callback arguments, in observation order
        self.notifications = []  # OSC 9 payloads kitty hands its notification manager, decoded as kitty does
        self.osc777_payloads = []  # Every OSC 777 payload kitty's parser dispatches, decoded as kitty does
        self.parser_errors = []  # Native diagnostic-parser error rows, not callback receipts
        self.progress = ReportedProgress()  # Window.progress: kitty's stored OSC 9;4 state, as kitty's Window.__init__ does
        self.clipboard_request_manager = ClipboardRequestManager(self.id)  # as kitty's Window.__init__ does
        self.program_status = ProgramStatus()  # as kitty's Window.__init__ does

    def write(self, data):
        raw = bytes(data)
        self.wtcbuf += raw
        self.responses += raw

    def no_reply(self, *args, **kwargs):
        """A Window callback that changes host or title state only and never writes to the child."""

    osc_context = on_reset = on_bell = no_reply
    program_status_changed = no_reply  # Window's tells watchers and redraws the tab bar.
    # The OSC 9;4 path's only stubs, both host side effects that never touch the stored Progress: the headless window
    # has no tab (Window.desktop_notify:1394-1395 updates the tab bar), and no timer loop for the finished-bar clear
    # (:1396 clear_progress_if_needed arms add_timer). Progress.update and screen.set_progress run as kitty runs them.
    clear_progress_if_needed = no_reply

    def tabref(self):
        return None
    color_profile_popped = on_activity_since_last_focus = send_signal_for_key = no_reply

    def cmd_output_marking(self, *args):
        mark = list(args)
        if args[0] is not None:
            # Screen coordinates at Kitty's applied-state callback, before later text or scrolling.
            mark.extend((self.screen.cursor.y, self.screen.cursor.x))
        self.cmd_output_markings.append(mark)

    def desktop_notify(self, osc_code, raw_data):
        # OSC 1337 only sets user variables (Window.osc_1337), and OSC 9 and 777 only show a notification;
        # OSC 99 can answer through the boss's notification manager, which is host state.
        if osc_code == 9:
            payload = str(raw_data, "utf-8", "replace")
            if not payload.startswith("4;"):
                # Window.desktop_notify passes this exact text to handle_notification_cmd; record it, show nothing.
                self.notifications.append(payload)
                return
        if osc_code == 777:
            # Window.desktop_notify receives every OSC 777 payload; record it verbatim, notify or not, show nothing.
            self.osc777_payloads.append(str(raw_data, "utf-8", "replace"))
            return
        if osc_code == 9:
            # OSC 9;4: kitty's own Window.desktop_notify parses it into self.progress; never re-parsed here.
            Window.desktop_notify(self, osc_code, raw_data)
            return
        if osc_code == 99:
            manager = get_boss().notification_manager
            command = manager.create_notification_cmd()
            metadata = str(raw_data, "utf-8", "replace").partition(";")[0]
            payload_type, _ = command.parse_metadata(metadata, command)
            if payload_type is PayloadType.query:
                # Reproduce only capability detection, using kitty's Window/manager and original reply encoding.
                Window.desktop_notify(self, osc_code, raw_data)
                return
            self.unreproduced.append("desktop_notify")

    def title_changed(self, title, raw=None):
        if hasattr(title, "tobytes"):
            self.title = bytes(title).decode("utf-8", errors="replace")
        else:
            self.title = str(title)

    def icon_changed(self, icon):
        if hasattr(icon, "tobytes"):
            self.icon_label = bytes(icon).decode("utf-8", errors="replace")
        else:
            self.icon_label = str(icon)

    def manipulate_title_stack(self, pop, title, icon):
        # Kitty's Window owns the title stack; its icon stack is not implemented.
        if not title:
            return
        if pop:
            if self.title_stack:
                self.title = self.title_stack.pop()
        elif self.title:
            self.title_stack.append(self.title)

    def drain_responses(self):
        """Drain and return accumulated response data."""
        data = self.responses
        self.responses = b""
        return data

    def drain_unreproduced(self):
        names = sorted(set(self.unreproduced))
        self.unreproduced = []
        return names

    def drain_prompts(self):
        prompts = self.prompts
        self.prompts = []
        return prompts

    def drain_cmd_output_markings(self):
        markings = self.cmd_output_markings
        self.cmd_output_markings = []
        return markings

    def drain_notifications(self):
        notifications = self.notifications
        self.notifications = []
        return notifications

    def drain_osc777_payloads(self):
        payloads = self.osc777_payloads
        self.osc777_payloads = []
        return payloads

    def record_parser_event(self, *event):
        if len(event) >= 3 and event[1] == "error":
            self.parser_errors.append({"version": ".".join(map(str, KITTY_VERSION)), "message": str(event[2])})

    def drain_parser_errors(self):
        errors = self.parser_errors
        self.parser_errors = []
        return errors

    def __getattr__(self, name):
        """Record any other callback kitty invokes (clipboard, file transfer, resize report, remote control)."""
        if name.startswith("__"):
            raise AttributeError(name)
        return lambda *a, **kw: self.unreproduced.append(name)


# Global state
screen = None
callbacks = None
cols = 80
rows = 24


class SharedMemoryPictures:
    """kitty reads a picture out of shared memory, and unlinks that memory, without asking the host. So the bridge asks
    for the same name as a file (t=s becomes t=f), which kitty does ask about. A command may be split over two feeds."""

    def __init__(self):
        self.lead = b""
        self.key = None

    def as_files(self, data):
        if self.key is None and b"\x1b_G" not in self.lead + data:
            self.lead = (self.lead + data)[-2:]
            return data
        changed = bytearray(data)
        for index, byte in enumerate(data):
            if self.key is not None:
                if byte in b";\x1b":
                    self.key = None
                elif byte == ord(","):
                    self.key = b""
                else:
                    if self.key == b"t=" and byte == ord("s"):
                        changed[index] = ord("f")
                    self.key = (self.key + bytes([byte]))[:3]
            self.lead = (self.lead + bytes([byte]))[-3:]
            if self.lead == b"\x1b_G":
                self.key = b""
        return bytes(changed)


def parse_bytes(s, data):
    """Feed bytes to the screen's VT parser (same as kitty_tests.parse_bytes)."""
    data = memoryview(callbacks.shared_memory_pictures.as_files(data))
    while data:
        dest = s.test_create_write_buffer()
        n = s.test_commit_write_buffer(data, dest)
        data = data[n:]
        s.test_parse_written_data(callbacks.record_parser_event)


def _safe_width(line, col):
    """Check if a cell is wide, handling kitty API quirks."""
    try:
        return line.width(col) == 2
    except (SystemError, ValueError):
        return False


class NativeModeStateUnavailable(RuntimeError):
    pass


# Written into the kitty install prefix by the build that unpacks and patches the official archive:
# {"schemaVersion": 1, "archiveHash", "nativeModulePath" (relative to the prefix), "nativeModuleSha256" (as patched)}.
# A kitty without it (a system or pip kitty) refuses native modes by name.
NATIVE_IDENTITY = Path("share/termless/kitty-native-identity.json")


def read_native_modes(native_screen):
    """Read only the header-derived fields of the independently attested Screen layout."""
    layout_path = Path(__file__).with_name("native-mode-layout.json")
    receipt_path = Path(__file__).with_name("native-mode-layout.receipt.json")

    def match(field, observed, expected):
        if type(observed) is not type(expected) or observed != expected:
            raise ValueError(f"{field}: expected {expected!r}; observed {observed!r}")

    try:
        import ctypes
        import kitty.fast_data_types as native
        from kitty.constants import version

        raw_layout = layout_path.read_bytes()
        receipt = json.loads(receipt_path.read_bytes())
        match("manifest sha256", hashlib.sha256(raw_layout).hexdigest(), receipt["sha256"])
        layout = json.loads(raw_layout)
        match("manifest schemaVersion", layout["schemaVersion"], 1)
        match("Kitty version", ".".join(map(str, version)), layout["kittyVersion"])
        match("Kitty source revision", native.KITTY_VCS_REV, layout["sourceCommit"])
        # The loaded module must be the one the pinned build produced from the reviewed archive. That build records
        # the patched module's path and sha beside it, so a re-patch (rpath, interpreter) needs no edit here (34034).
        module_path = Path(native.__file__).resolve()
        prefix = next((parent for parent in module_path.parents if (parent / NATIVE_IDENTITY).is_file()), None)
        if prefix is None:
            raise ValueError(f"native identity: no {NATIVE_IDENTITY} above {module_path}; not the pinned kitty build")
        identity_path = prefix / NATIVE_IDENTITY
        try:
            identity = json.loads(identity_path.read_bytes())
        except json.JSONDecodeError as error:
            raise ValueError(f"native identity {identity_path}: does not parse: {error}") from error
        if type(identity) is not dict:
            raise ValueError(f"native identity {identity_path}: expected an object; observed {type(identity).__name__}")
        for field in ("schemaVersion", "archiveHash", "nativeModulePath", "nativeModuleSha256"):
            if field not in identity:
                raise ValueError(f"native identity {identity_path}: lacks {field}")
        # Trusted for these equalities only: the prefix is the one whose recorded path names the loaded module.
        match("native identity schemaVersion", identity["schemaVersion"], 1)
        match("native module path", module_path.relative_to(prefix).as_posix(), identity["nativeModulePath"])
        match("native module sha256", hashlib.sha256(module_path.read_bytes()).hexdigest(), identity["nativeModuleSha256"])
        match("archive hash", identity["archiveHash"], layout["reviewedArchiveHash"])
        if type(native_screen) is not native.Screen:
            raise ValueError(f"Screen type identity: expected {native.Screen!r}; observed {type(native_screen)!r}")

        target = layout["platform"]
        for field, observed in (("system", platform.system()), ("machine", platform.machine()),
                                ("byteOrder", sys.byteorder), ("pointerSize", ctypes.sizeof(ctypes.c_void_p))):
            match(f"platform.{field}", observed, target[field])
        python = layout["python"]
        for field, observed in (("implementation", platform.python_implementation()),
                                ("major", sys.version_info.major), ("minor", sys.version_info.minor)):
            match(f"python.{field}", observed, python[field])
        for field, key in (("pyDebug", "Py_DEBUG"), ("pyTraceRefs", "Py_TRACE_REFS"),
                           ("pyGilDisabled", "Py_GIL_DISABLED")):
            match(f"python.{field} manifest", python[field], 0)
            match(f"python.{field}", sysconfig.get_config_var(key), python[field])

        screen_layout = layout["screen"]
        match("Screen basicsize", type(native_screen).__basicsize__, screen_layout["size"])
        match("Screen itemsize", type(native_screen).__itemsize__, 0)
        readers = (("reverseVideo", ctypes.c_bool, "bool"), ("syncOutput", ctypes.c_int64, "int64_t"),
                   ("mouseTracking", ctypes.c_uint, "unsigned int"))
        for name, scalar, c_type in readers:
            field = screen_layout[name]
            match(f"{name}.cType", field["cType"], c_type)
            match(f"{name}.width", field["width"], ctypes.sizeof(scalar))
            offset = field["offset"]
            if type(offset) is not int or offset < 0 or offset + field["width"] > screen_layout["size"]:
                raise ValueError(f"{name}.offset: {offset!r} is outside Screen size {screen_layout['size']}")
            if offset % ctypes.alignment(scalar):
                raise ValueError(f"{name}.offset: {offset} is not aligned for {c_type}")

        # L1: the build receipt proves header offsets/widths agree with the pinned native ELF,
        # and header sizeof(Screen) agrees with the runtime. Revalidate L2 above on every snapshot.
        # Keep native_screen strongly referenced under the normal GIL; ctypes scalar reads do not release it.
        address = id(native_screen)
        return {
            "reverseVideo": ctypes.c_bool.from_address(address + screen_layout["reverseVideo"]["offset"]).value,
            "syncOutput": ctypes.c_int64.from_address(address + screen_layout["syncOutput"]["offset"]).value != 0,
            "mouseTracking": ctypes.c_uint.from_address(address + screen_layout["mouseTracking"]["offset"]).value != 0,
        }
    except (OSError, ValueError, KeyError, TypeError, ImportError, AttributeError) as error:
        raise NativeModeStateUnavailable(
            f"KITTY_NATIVE_STATE_UNAVAILABLE: Kitty native modes at {layout_path} (receipt {receipt_path}): {error}"
        ) from error


def make_snapshot():
    """Create a full terminal state snapshot."""
    global screen, callbacks, cols, rows

    if screen is None:
        return {"error": "not initialized"}

    # All readers use chronological rows in the selected buffer, independent of viewport scrolling.
    alternate = screen.is_using_alternate_linebuf()
    hist = screen.historybuf
    history_rows = 0 if alternate else hist.count
    cell_rows = []
    text_lines = []
    for row in range(history_rows + rows):
        screen_row = row - history_rows
        # HistoryBuf.line returns a borrowed Line: serialize it before requesting another history row.
        line = hist.line(history_rows - 1 - row) if screen_row < 0 else screen.line(screen_row)
        cpu = screen.cpu_cells(screen_row)
        cell_row = []
        for col in range(cols):
            cell_data = cpu[col]
            cur = line.cursor_from(col)

            text = cell_data["text"]
            if not text or text == "\0":
                text = ""

            # cpu_cells carries Kitty's stored id:URI. Match get_hyperlink_for_id(..., only_url=True): strip only the
            # first colon, retaining every URI colon and an empty URI. Missing or malformed expected metadata is fatal.
            hyperlink = cell_data["hyperlink"]
            if hyperlink is not None:
                if not isinstance(hyperlink, str):
                    raise TypeError("Kitty CPU-cell hyperlink must be a string or None")
                if ":" not in hyperlink:
                    raise ValueError("Kitty CPU-cell hyperlink is missing its id:URI separator")
                hyperlink = hyperlink.split(":", 1)[1]

            cell_row.append({
                "text": text,
                "hyperlink": hyperlink,
                "fg": decode_color(cur.fg),
                "bg": decode_color(cur.bg),
                "bold": cur.bold,
                "dim": cur.dim,
                "italic": cur.italic,
                "underline": decode_underline(cur.decoration),
                "underlineColor": decode_color(cur.decoration_fg),
                "strikethrough": cur.strikethrough,
                "inverse": cur.reverse,
                "blink": cur.text_blink if hasattr(cur, "text_blink") else False,
                "wide": _safe_width(line, col),
            })
        cell_rows.append(cell_row)
        text_lines.append("".join(
            cell["text"] or ("" if col > 0 and cell_row[col - 1]["wide"] else " ")
            for col, cell in enumerate(cell_row)
        ).rstrip())

    # Cursor
    cursor = {
        "x": screen.cursor.x,
        "y": screen.cursor.y,
        "visible": screen.cursor_visible,
        "style": decode_cursor_shape(screen.cursor.shape),
    }

    # Title
    title = callbacks.title if callbacks else ""

    # Existing exposed properties plus the two independently attested native fields.
    modes = {
        "altScreen": alternate,
        "bracketedPaste": screen.in_bracketed_paste_mode,
        "applicationCursor": screen.cursor_key_mode,
        "cursorVisible": screen.cursor_visible,
        "focusTracking": screen.focus_tracking_enabled,
        "colorSchemeReporting": screen.color_preference_notification,
    }
    native_mode_error = None
    try:
        modes.update(read_native_modes(screen))
    except NativeModeStateUnavailable as error:
        # Preserve generic snapshots; the two requesting getMode calls surface this exact diagnostic.
        native_mode_error = str(error)

    # Scrollback
    scrollback = {
        "viewportOffset": screen.scrolled_by,
        "totalLines": history_rows + rows,
        "screenLines": rows,
    }

    # Full text
    text = "\n".join(text_lines)

    # Drain any accumulated response data (DA1/DA2/DSR responses)
    response_data = callbacks.drain_responses() if callbacks else b""
    unreproduced = callbacks.drain_unreproduced() if callbacks else []
    prompts = callbacks.drain_prompts() if callbacks else []
    cmd_output_markings = callbacks.drain_cmd_output_markings() if callbacks else []
    notifications = callbacks.drain_notifications() if callbacks else []
    osc777_payloads = callbacks.drain_osc777_payloads() if callbacks else []
    parser_errors = callbacks.drain_parser_errors() if callbacks else []

    cwd = screen.last_reported_cwd
    result = {
        "cwd": str(cwd, "utf-8", "replace") if cwd else None,
        "cells": cell_rows,
        "cursor": cursor,
        "title": title,
        "iconLabel": callbacks.icon_label if callbacks else "",
        "modes": modes,
        "scrollback": scrollback,
        "text": text,
    }
    if native_mode_error is not None:
        result["nativeModeError"] = native_mode_error
    if response_data:
        result["responses"] = base64.b64encode(response_data).decode("ascii")
    if unreproduced:
        result["unreproduced"] = unreproduced
    if prompts:
        result["prompts"] = prompts
    if cmd_output_markings:
        result["cmdOutputMarkings"] = cmd_output_markings
    if notifications:
        result["notifications"] = notifications
    if osc777_payloads:
        result["osc777Payloads"] = osc777_payloads
    if parser_errors:
        result["parserErrors"] = parser_errors
    if callbacks and callbacks.progress.reported:
        # kitty's stored state verbatim: ProgressState value (unset=0 .. paused=4) and its stored percent.
        result["progress"] = {"state": callbacks.progress.state.value, "value": callbacks.progress.percent}
    boss = get_boss()
    if boss is None:
        raise RuntimeError("kitty bridge snapshot has no boss; clipboard state is unknown, never empty")
    result["clipboard"] = {
        "writes": boss.clipboard_writes(),
        "control": list(get_options().clipboard_control),
    }
    return result


def handle_command(cmd):
    """Process a single command and return a response."""
    global screen, callbacks, cols, rows

    op = cmd.get("op")

    if op == "init":
        cols = cmd.get("cols", 80)
        rows = cmd.get("rows", 24)
        scrollback_limit = cmd.get("scrollbackLimit", 1000)

        set_options(defaults._replace(clipboard_control=HEADLESS_CLIPBOARD_CONTROL))
        callbacks = Callbacks()
        set_boss(HeadlessBoss(callbacks))
        # Screen(callbacks, lines, cols, scrollback, cell_width, cell_height, window_id, test_child)
        # Kitty answers CSI 14t/16t from this cell size and keeps it across resize. It is the caller's declared
        # pixel geometry; none declared keeps 0x0, so headless Screen never invents pixel metrics.
        cell_width = cmd.get("cellWidth", 0)
        cell_height = cmd.get("cellHeight", 0)
        screen = Screen(callbacks, rows, cols, scrollback_limit, cell_width, cell_height, 0, callbacks)
        callbacks.screen = screen
        return {"ok": True}

    elif op == "encode-paste":
        data = base64.b64decode(cmd["data"], validate=True)
        response_prefix = callbacks.responses
        wtc_prefix = callbacks.wtcbuf
        failures = []
        try:
            screen.paste(data)
            encoded = callbacks.responses[len(response_prefix):]
        except Exception as error:
            failures.append(error)
        finally:
            # Kitty prints C-to-Python callback exceptions and continues. Never mistake that for empty output.
            if callback_errors:
                failures.append(RuntimeError("kitty Window callback raised during paste: " + "".join(callback_errors)))
                callback_errors.clear()
            # Attempt both restorations, preserving the original queued prefixes even on an encode failure.
            for name, prefix in (("responses", response_prefix), ("wtcbuf", wtc_prefix)):
                try:
                    setattr(callbacks, name, prefix)
                except Exception as error:
                    failures.append(error)
        if len(failures) == 1:
            raise failures[0]
        if failures:
            raise ExceptionGroup("Kitty paste encoding and cleanup failed", failures)
        return {"ok": True, "pasteEncoding": base64.b64encode(encoded).decode("ascii")}

    elif op == "feed":
        data = base64.b64decode(cmd["data"])
        # Clear response buffer before feeding so we capture only this feed's responses
        if callbacks:
            callbacks.drain_responses()
            callbacks.drain_unreproduced()
            callbacks.drain_prompts()
            callbacks.drain_cmd_output_markings()
            callbacks.drain_notifications()
            callbacks.drain_osc777_payloads()
            callbacks.drain_parser_errors()
        parse_bytes(screen, data)
        if callback_errors:
            raised = "".join(callback_errors)
            callback_errors.clear()
            return {"error": "kitty Window callback raised during feed", "traceback": raised}
        result = {"ok": True}
        # Include any response data generated by this feed (DA1/DA2/DSR)
        if callbacks:
            resp = callbacks.drain_responses()
            if resp:
                result["responses"] = base64.b64encode(resp).decode("ascii")
            unreproduced = callbacks.drain_unreproduced()
            if unreproduced:
                result["unreproduced"] = unreproduced
            prompts = callbacks.drain_prompts()
            if prompts:
                result["prompts"] = prompts
            cmd_output_markings = callbacks.drain_cmd_output_markings()
            if cmd_output_markings:
                result["cmdOutputMarkings"] = cmd_output_markings
            notifications = callbacks.drain_notifications()
            if notifications:
                result["notifications"] = notifications
            osc777_payloads = callbacks.drain_osc777_payloads()
            if osc777_payloads:
                result["osc777Payloads"] = osc777_payloads
            parser_errors = callbacks.drain_parser_errors()
            if parser_errors:
                result["parserErrors"] = parser_errors
        return result

    elif op == "encode-mouse":
        event = cmd["event"]
        pixel = event.get("pixel")
        # send_mouse_event takes protocol button numbers, not GLFW mouse button constants.
        buttons = {"left": 1, "middle": 2, "right": 3, "wheelUp": 4, "wheelDown": 5, "none": 0}
        actions = {
            "press": native.PRESS,
            "release": native.RELEASE,
            "move": native.MOVE if event["button"] == "none" else native.DRAG,
        }
        mods = 0
        for field, constant in (("shift", "SHIFT"), ("ctrl", "CONTROL"), ("alt", "ALT")):
            if event.get(field):
                mods |= getattr(native, "GLFW_MOD_" + constant)
        response_prefix, wtc_prefix = callbacks.responses, callbacks.wtcbuf
        try:
            sent = native.send_mouse_event(
                screen, event["x"], event["y"], buttons[event["button"]], actions[event["action"]], mods,
                # Termless pixel offsets are zero-based; Kitty writes these wire coordinates verbatim.
                pixel["x"] + 1 if pixel is not None else 0, pixel["y"] + 1 if pixel is not None else 0,
            )
            encoded = callbacks.responses[len(response_prefix):]
            if callback_errors:
                raised = "".join(callback_errors)
                callback_errors.clear()
                raise RuntimeError("kitty Window callback raised during mouse encoding: " + raised)
        finally:
            callbacks.responses, callbacks.wtcbuf = response_prefix, wtc_prefix
        return {"encodedMouse": base64.b64encode(encoded).decode("ascii") if sent else None}

    elif op == "encode-key":
        event = cmd["event"]
        key = event["key"]
        names = {
            "ArrowUp": "UP", "ArrowDown": "DOWN", "ArrowLeft": "LEFT", "ArrowRight": "RIGHT",
            "Home": "HOME", "End": "END", "PageUp": "PAGE_UP", "PageDown": "PAGE_DOWN",
            "Enter": "ENTER", "Tab": "TAB", "Backspace": "BACKSPACE", "Delete": "DELETE", "Escape": "ESCAPE",
            "Control": "LEFT_CONTROL", "Shift": "LEFT_SHIFT", "Alt": "LEFT_ALT", "Meta": "LEFT_SUPER",
            **{f"F{i}": f"F{i}" for i in range(1, 13)},
        }
        scalar = " " if key == "Space" else key
        if key in names:
            native_key = getattr(native, "GLFW_FKEY_" + names[key])
            text = ""
        elif len(scalar) == 1 and not 0xD800 <= ord(scalar) <= 0xDFFF:
            if event.get("shift") and not event.get("shifted"):
                raise ValueError("Kitty Shift with a printable scalar needs a keyboard-layout fixture")
            native_key = ord(scalar)
            text = "" if any(event.get(m) for m in ("ctrl", "alt", "super")) else event.get("shifted", scalar)
        else:
            raise ValueError(f"Kitty key encoding requires one named key or Unicode scalar: {key!r}")
        mods = 0
        for field, constant in (("shift", "SHIFT"), ("ctrl", "CONTROL"), ("alt", "ALT"), ("super", "SUPER")):
            if event.get(field):
                mods |= getattr(native, "GLFW_MOD_" + constant)
        action = {"press": native.GLFW_PRESS, "release": native.GLFW_RELEASE}[event.get("action", "press")]
        encoded = native.encode_key_for_tty(
            key=native_key, shifted_key=ord(event.get("shifted", "\0")), alternate_key=0, mods=mods, action=action,
            key_encoding_flags=screen.current_key_encoding_flags(), text=text, cursor_key_mode=screen.cursor_key_mode,
        )
        return {"encodedKey": base64.b64encode(encoded.encode("utf-8")).decode("ascii"),
                "keyAction": "release" if action == native.GLFW_RELEASE else "press"}

    elif op == "resize":
        cols = cmd["cols"]
        rows = cmd["rows"]
        screen.resize(rows, cols)
        return {"ok": True}

    elif op == "reset":
        screen.reset()
        return {"ok": True}

    elif op == "scroll":
        delta = cmd["delta"]
        # delta > 0 = towards recent (down), delta < 0 = towards older (up)
        # screen.scroll(count, upward): upward=True shows older lines
        screen.scroll(abs(delta), delta < 0)
        return {"ok": True}

    elif op == "snapshot":
        return make_snapshot()

    elif op == "quit":
        return {"ok": True, "quit": True}

    else:
        return {"error": f"unknown command: {op}"}


def main():
    """Main loop: read JSON commands from stdin, write JSON responses to stdout."""
    # Signal readiness
    sys.stdout.write('{"ready":true}\n')
    sys.stdout.flush()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue

        try:
            cmd = json.loads(line)
            result = handle_command(cmd)
        except Exception as e:
            result = {"error": str(e), "traceback": traceback.format_exc()}

        sys.stdout.write(json.dumps(result) + "\n")
        sys.stdout.flush()

        if result.get("quit"):
            break


def batch_main():
    """Batch mode: read all commands from stdin as JSON, replay them, return snapshot.

    Input format (JSON on stdin):
      { "commands": [ {op: "init", ...}, {op: "feed", ...}, ... ] }

    Output (JSON on stdout):
      The result of a snapshot after all commands have been replayed.
      If any command fails, returns the error immediately.
    """
    try:
        raw = sys.stdin.read()
        batch = json.loads(raw)
        commands = batch.get("commands", [])

        # Accumulate response data from all feed commands
        all_responses = b""
        paste_encoding = None
        encoded_key = None
        encoded_mouse = None
        mouse_encoding_requested = False
        all_unreproduced = []  # In feed order, so a later replay can be prefix-compared like responses
        all_prompts = []  # Likewise prefix-compared
        all_cmd_output_markings = []  # Native observations; retain duplicate-valued callbacks and reset history
        all_notifications = []  # Likewise: every OSC 9 payload in feed order, duplicates included
        all_osc777_payloads = []  # Likewise for OSC 777
        all_parser_errors = []  # Preserve one native error row per parser event, in feed order
        for cmd in commands:
            result = handle_command(cmd)
            if result.get("error"):
                sys.stdout.write(json.dumps(result) + "\n")
                return
            if "pasteEncoding" in result:
                paste_encoding = result["pasteEncoding"]
            if "encodedKey" in result:
                encoded_key = result
            if "encodedMouse" in result:
                encoded_mouse = result["encodedMouse"]
                mouse_encoding_requested = True
            # Collect per-feed response data
            if "responses" in result:
                all_responses += base64.b64decode(result["responses"])
            all_unreproduced.extend(result.get("unreproduced", ()))
            all_prompts.extend(result.get("prompts", ()))
            all_cmd_output_markings.extend(result.get("cmdOutputMarkings", ()))
            all_notifications.extend(result.get("notifications", ()))
            all_osc777_payloads.extend(result.get("osc777Payloads", ()))
            all_parser_errors.extend(result.get("parserErrors", ()))

        # Return the final snapshot with accumulated responses
        snapshot = make_snapshot()
        if paste_encoding is not None:
            snapshot["pasteEncoding"] = paste_encoding
        if encoded_key is not None:
            snapshot.update(encoded_key)
        if mouse_encoding_requested:
            snapshot["encodedMouse"] = encoded_mouse
        all_cmd_output_markings.extend(snapshot.get("cmdOutputMarkings", ()))
        if all_cmd_output_markings:
            snapshot["cmdOutputMarkings"] = all_cmd_output_markings
        all_notifications.extend(snapshot.get("notifications", ()))
        if all_notifications:
            snapshot["notifications"] = all_notifications
        all_osc777_payloads.extend(snapshot.get("osc777Payloads", ()))
        if all_osc777_payloads:
            snapshot["osc777Payloads"] = all_osc777_payloads
        all_parser_errors.extend(snapshot.get("parserErrors", ()))
        if all_parser_errors:
            snapshot["parserErrors"] = all_parser_errors
        if all_responses:
            snapshot["responses"] = base64.b64encode(all_responses).decode("ascii")
        if all_unreproduced:
            snapshot["unreproduced"] = all_unreproduced
        if all_prompts:
            snapshot["prompts"] = all_prompts
        sys.stdout.write(json.dumps(snapshot) + "\n")
    except Exception as e:
        sys.stdout.write(json.dumps({
            "error": str(e),
            "traceback": traceback.format_exc(),
        }) + "\n")


if __name__ == "__main__":
    main()
