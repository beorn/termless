/// N-API bindings for Ghostty's terminal emulation core.
///
/// Uses Ghostty's Zig API directly (not the C headers) for full access to
/// the terminal state machine, screen buffer, cell styles, and scrollback.
/// Exposes a headless terminal to Node.js/Bun via napigen.
const std = @import("std");
const napigen = @import("napigen");
const ghostty = @import("ghostty");
const ghostty_options = @import("ghostty_terminal_options");

// ghostty's lib_vt.zig public API — types are exported directly,
// not under a `terminal` namespace.
const Terminal = ghostty.Terminal;
const Screen = ghostty.Screen;
const PageList = ghostty.PageList;
const Cell = ghostty.Cell;
const Page = ghostty.Page;
const Style = ghostty.Style;
const EngineHandler = ghostty.TerminalStream.Handler;
const StreamAction = ghostty.StreamAction;
const point = ghostty.point;
const size = ghostty.size;

// ─── Ghostty's own log ──────────────────────────────────

pub const std_options: std.Options = .{
    .log_scope_levels = &.{.{ .scope = .stream, .level = .debug }},
    .logFn = readLog,
};

threadlocal var reading: ?*ResponseHandler = null;

fn readLog(
    comptime level: std.log.Level,
    comptime scope: @TypeOf(.enum_literal),
    comptime format: []const u8,
    args: anytype,
) void {
    if (scope != .stream) return std.log.defaultLog(level, scope, format, args);
    const csi = "ignoring unimplemented CSI ";
    if (comptime std.mem.startsWith(u8, format, csi) and std.mem.endsWith(u8, format, " with intermediates: {s}")) {
        const handler = reading orelse return;
        var code: [8]u8 = undefined;
        handler.noteUnhandled("csi", std.fmt.bufPrint(&code, "{s}{c}", .{ args[0], format[csi.len] }) catch return);
    } else if (comptime std.mem.eql(u8, format, "unimplemented OSC callback: {}")) {
        const handler = reading orelse return;
        handler.noteUnhandled("osc", switch (args[0]) {
            .hierarchical_context => "3008",
            .kitty_text_sizing => "66",
            .kitty_desktop_notification => "99",
            else => return,
        });
    }
}

// ─── Allocator ──────────────────────────────────────────

var gpa: std.heap.DebugAllocator(.{}) = .init;
const allocator = gpa.allocator();

/// Copy native bytes into JS-owned storage; shared by native input encoders.
fn jsBytes(js: *napigen.JsContext, bytes: []const u8) !napigen.napi_value {
    var result: napigen.napi_value = undefined;
    try napigen.check(napigen.napi.napi_create_buffer_copy(
        js.env,
        bytes.len,
        if (bytes.len == 0) null else @ptrCast(bytes.ptr),
        null,
        &result,
    ));
    return result;
}

// ─── Reply handler ──────────────────────────────────────

/// The engine-emitted OSC 9;4 report (Ghostty 332b2aef src/terminal/osc.zig:199-213): a State enum remove=0, set=1,
/// error=2, indeterminate=3, pause=4 and an optional u8 progress, stored verbatim from stream.zig:2042-2043.
const ProgressReport = StreamAction.Value(.progress_report);

/// One engine-emitted OSC 9/777 toast (Ghostty 332b2aef src/terminal/osc.zig:94-98, emitted at stream.zig:2022-2027):
/// OSC 9 builds title "" (osc/parsers/osc9.zig:279-281), OSC 777 notify builds {title, body}
/// (osc/parsers/rxvt_extension.zig:24-43). Both strings are owned copies.
const Toast = struct {
    title: []const u8,
    body: []const u8,
};

/// Owned copies of typed engine actions; Terminal itself does not retain command-end status.
const SemanticMark = struct {
    kind: enum { prompt, command, output, command_end },
    row: u16 = 0,
    col: u16 = 0,
    status: []const u8 = "",
};

const ClipboardWrite = struct {
    selector: u8,
    payload: []const u8,
};

const UnhandledSequence = struct {
    kind: []const u8,
    code: []const u8,
};

/// How often the engine called each action, and each colour request by what it asks about.
const EngineEvents = struct {
    actions: std.EnumArray(StreamAction.Tag, u32) = .initFill(0),
    special_colors: u32 = 0,
};

const max_unhandled = 4096;

const unknown_max_bytes = 4096;

const CellGeometry = struct { width: u32, height: u32 };

/// Retains the adapter's typed observations and queues Ghostty's own replies for JS.
const ResponseHandler = struct {
    engine: EngineHandler,
    as_shipped: bool,
    program_state: ?ghostty.osc.Command.ProgramStatus.State = null,
    title: *[]const u8,
    /// The last progress report the engine emitted; null until the first one.
    progress: *?ProgressReport,
    /// Every toast the engine emitted since the handle was created, in order.
    toasts: *std.ArrayList(Toast),
    semantic_marks: *std.ArrayList(SemanticMark),
    clipboard_writes: *std.ArrayList(ClipboardWrite),
    unhandled: *std.ArrayList(UnhandledSequence),
    unhandled_truncated: *bool,
    events: *EngineEvents,
    paste_selector: *?u8,
    cell_geometry: ?CellGeometry = null,
    /// Reply bytes not yet read by `readResponse`, in stream order.
    pending: std.ArrayList(u8) = .empty,
    /// The bytes handed to JS by the last `readResponse`; valid until the next read.
    read: std.ArrayList(u8) = .empty,

    pub fn deinit(self: *ResponseHandler) void {
        self.pending.deinit(allocator);
        self.read.deinit(allocator);
        self.engine.deinit();
    }

    fn queueEngineReply(engine: *EngineHandler, bytes: []const u8) void {
        const self: *ResponseHandler = @fieldParentPtr("engine", engine);
        self.pending.appendSlice(allocator, bytes) catch {
            engine.semantic_failure = true;
        };
    }

    fn deviceAttributes(_: *EngineHandler) ghostty.device_attributes.Attributes {
        return .{};
    }

    fn colorScheme(_: *EngineHandler) ?ghostty.device_status.ColorScheme {
        return .dark;
    }

    fn programStatus(engine: *EngineHandler, report: ghostty.osc.Command.ProgramStatus.Report) void {
        const self: *ResponseHandler = @fieldParentPtr("engine", engine);
        self.program_state = if (report.state == .clear) null else report.state;
    }

    fn hostSize(engine: *EngineHandler) ?ghostty.size_report.Size {
        const self: *ResponseHandler = @fieldParentPtr("engine", engine);
        const cell = self.cell_geometry orelse return null;
        return .{
            .rows = engine.terminal.rows,
            .columns = engine.terminal.cols,
            .cell_width = cell.width,
            .cell_height = cell.height,
        };
    }

    fn queueUnknownSequence(engine: *EngineHandler, sequence: EngineHandler.UnknownSequence) void {
        const self: *ResponseHandler = @fieldParentPtr("engine", engine);
        const osc = switch (sequence) {
            .osc => |osc| osc,
            else => return,
        };
        self.noteUnhandled("osc", oscNumberOf(osc.content) orelse return);
    }

    /// Each refused command once, in the order they first came.
    fn noteUnhandled(self: *ResponseHandler, kind: []const u8, code: []const u8) void {
        for (self.unhandled.items) |seen| {
            if (std.mem.eql(u8, seen.kind, kind) and std.mem.eql(u8, seen.code, code)) return;
        }
        if (self.unhandled.items.len >= max_unhandled) {
            self.unhandled_truncated.* = true;
            return;
        }
        const owned = allocator.dupe(u8, code) catch {
            self.engine.semantic_failure = true;
            return;
        };
        self.unhandled.append(allocator, .{ .kind = kind, .code = owned }) catch {
            allocator.free(owned);
            self.engine.semantic_failure = true;
        };
    }

    fn reportSize(self: *ResponseHandler, style: ghostty.SizeReportStyle) !void {
        if (self.cell_geometry != null) return self.engine.vt(.size_report, style);
        // The headless grid still has rows and columns when the host supplied no pixel geometry.
        const grid_style: ghostty.size_report.Style = switch (style) {
            .csi_18_t => .csi_18_t,
            .csi_19_t => .csi_19_t,
            else => return self.engine.vt(.size_report, style),
        };
        const terminal = self.engine.terminal;
        var bytes: [64]u8 = undefined;
        var writer: std.Io.Writer = .fixed(&bytes);
        try ghostty.size_report.encode(&writer, grid_style, .{
            .rows = terminal.rows,
            .columns = terminal.cols,
            .cell_width = 0,
            .cell_height = 0,
        });
        try self.pending.appendSlice(allocator, writer.buffered());
    }

    pub fn vt(
        self: *ResponseHandler,
        comptime action: StreamAction.Tag,
        value: StreamAction.Value(action),
    ) void {
        self.events.actions.getPtr(action).* +|= 1;
        if (action == .color_operation) {
            var requests = value.requests.constIterator(0);
            while (requests.next()) |request| switch (request.*) {
                .set => |set| if (set.target == .special) {
                    self.events.special_colors +|= 1;
                },
                .query, .reset => |target| if (target == .special) {
                    self.events.special_colors +|= 1;
                },
                .reset_special => self.events.special_colors +|= 1,
                .reset_palette => {},
            };
        }
        if (self.as_shipped) switch (action) {
            .semantic_prompt, .clipboard_contents, .progress_report, .show_desktop_notification => {},
            else => return self.engine.vt(action, value),
        };
        self.vtFallible(action, value) catch {
            self.engine.semantic_failure = true;
        };
    }

    fn vtFallible(
        self: *ResponseHandler,
        comptime action: StreamAction.Tag,
        value: StreamAction.Value(action),
    ) !void {
        const terminal = self.engine.terminal;
        switch (action) {
            .semantic_prompt => {
                // A may first move to a fresh line. Read the resulting engine state, never pre-action coordinates.
                self.engine.vt(action, value);
                const cursor = &terminal.screens.active.cursor;
                switch (value.action) {
                    .fresh_line_new_prompt, .prompt_start, .new_command => {
                        if (cursor.semantic_content == .prompt and cursor.page_row.semantic_prompt != .none) {
                            try self.semantic_marks.append(allocator, .{ .kind = .prompt, .row = cursor.y, .col = cursor.x });
                        }
                    },
                    .end_prompt_start_input, .end_prompt_start_input_terminate_eol => {
                        if (cursor.semantic_content == .input) {
                            try self.semantic_marks.append(allocator, .{ .kind = .command, .row = cursor.y, .col = cursor.x });
                        }
                    },
                    .end_input_start_output => {
                        if (cursor.semantic_content == .output) {
                            try self.semantic_marks.append(allocator, .{ .kind = .output, .row = cursor.y, .col = cursor.x });
                        }
                    },
                    .end_command => {
                        // Ghostty 332b semantic_prompt.zig:137-159 validates the first token as i32.
                        // Preserve its original spelling only when the engine's own reader accepts it.
                        const raw = value.options_unvalidated;
                        const status = if (value.readOption(.exit_code) != null)
                            raw[0 .. std.mem.indexOfScalar(u8, raw, ';') orelse raw.len]
                        else
                            "";
                        const copy = try allocator.dupe(u8, status);
                        errdefer allocator.free(copy);
                        try self.semantic_marks.append(allocator, .{ .kind = .command_end, .status = copy });
                    },
                    .fresh_line => {},
                }
            },
            .clipboard_contents => {
                // The engine passes encoded payload bytes unchanged; only exact '?' is a host read request.
                if (value.data.len == 1 and value.data[0] == '?') {
                    self.paste_selector.* = value.kind;
                } else {
                    const copy = try allocator.dupe(u8, value.data);
                    errdefer allocator.free(copy);
                    try self.clipboard_writes.append(allocator, .{ .selector = value.kind, .payload = copy });
                }
                self.engine.vt(action, value);
            },
            .report_pwd => try terminal.setPwd(value.url),
            .progress_report => {
                // Record the engine's emitted report verbatim, then forward it unchanged.
                self.progress.* = value;
                self.engine.vt(action, value);
            },
            .show_desktop_notification => {
                // Record the engine's emitted toast verbatim, then forward it unchanged.
                const title = try allocator.dupe(u8, value.title);
                errdefer allocator.free(title);
                const body = try allocator.dupe(u8, value.body);
                errdefer allocator.free(body);
                try self.toasts.append(allocator, .{ .title = title, .body = body });
                self.engine.vt(action, value);
            },
            .window_title => {
                // The engine validates and emits this title; never parse OSC bytes here.
                const title = try allocator.dupe(u8, value.title);
                allocator.free(self.title.*);
                self.title.* = title;
            },
            // An in-process terminal has no window visibility to report.
            .device_status => if (value.request != .visibility) self.engine.vt(action, value),
            .size_report => try self.reportSize(value),
            .color_operation => {
                // OSC 4/5/10-19 in request order (Ghostty 332b2aef stream_handler.zig colorOperation
                // :1204-1425). Each set or reset goes to readonly alone, so a later query reads the colour
                // it left; each query reads live terminal.colors. Reports use Ghostty's shipped
                // `osc-color-report-format` default, 16-bit (src/config/Config.zig:2881); the other config
                // branches are not ported. Like termio, special, highlight, pointer and tektronix colours
                // are not reported. termio unwraps an unset foreground/background (`.?`, :1341-1344) and
                // would panic; this adapter skips only that request instead (@cto 1c6ca570), never a value.
                var it = value.requests.constIterator(0);
                while (it.next()) |request| switch (request.*) {
                    .query => |target| {
                        const colors = &terminal.colors;
                        const rgb = switch (target) {
                            .palette => |index| colors.palette.current[index],
                            .dynamic => |dynamic| switch (dynamic) {
                                .foreground => colors.foreground.get() orelse continue,
                                .background => colors.background.get() orelse continue,
                                .cursor => colors.cursor.get() orelse colors.foreground.get() orelse continue,
                                else => continue,
                            },
                            .special => continue,
                        };
                        switch (target) {
                            .palette => |index| try self.reply("\x1b]4;{d};rgb:{x:0>4}/{x:0>4}/{x:0>4}", .{
                                index,
                                @as(u16, rgb.r) * 257,
                                @as(u16, rgb.g) * 257,
                                @as(u16, rgb.b) * 257,
                            }),
                            .dynamic => |dynamic| try self.reply("\x1b]{d};rgb:{x:0>4}/{x:0>4}/{x:0>4}", .{
                                @intFromEnum(dynamic),
                                @as(u16, rgb.r) * 257,
                                @as(u16, rgb.g) * 257,
                                @as(u16, rgb.b) * 257,
                            }),
                            .special => unreachable,
                        }
                        try self.reply("{s}", .{value.terminator.string()});
                    },
                    else => {
                        var one: @TypeOf(value.requests) = .{};
                        defer one.deinit(allocator);
                        try one.append(allocator, request.*);
                        self.engine.vt(.color_operation, .{ .op = value.op, .requests = one, .terminator = value.terminator });
                    },
                };
            },
            .kitty_color_report => {
                // OSC 21 in request order (Ghostty 332b2aef stream_handler.zig kittyColorReport
                // :1455-1545): the first query writes the `ESC ] 21` prefix, a query for an unset colour
                // writes `;key=`, an unsupported special key is skipped after that prefix, and the reply
                // ends with the request's own terminator. Each set or reset goes to readonly alone, so a
                // later query reads the colour it left; each query reads live terminal.colors.
                var wrote = false;
                for (value.list.items) |item| switch (item) {
                    .query => |key| {
                        if (!wrote) try self.reply("\x1b]21", .{});
                        wrote = true;
                        const colors = &terminal.colors;
                        const rgb: ?ghostty.color.RGB = switch (key) {
                            .palette => |index| colors.palette.current[index],
                            .special => |special| switch (special) {
                                .foreground => colors.foreground.get(),
                                .background => colors.background.get(),
                                .cursor => colors.cursor.get(),
                                else => continue,
                            },
                        };
                        if (rgb) |c| {
                            try self.reply(";{f}=rgb:{x:0>2}/{x:0>2}/{x:0>2}", .{ key, c.r, c.g, c.b });
                        } else {
                            try self.reply(";{f}=", .{key});
                        }
                    },
                    else => {
                        var one = [_]@TypeOf(item){item};
                        self.engine.vt(.kitty_color_report, .{
                            .list = .{ .items = &one, .capacity = one.len, .pointer_stability = .{} },
                            .terminator = value.terminator,
                        });
                    },
                };
                if (wrote) try self.reply("{s}", .{value.terminator.string()});
            },
            else => self.engine.vt(action, value),
        }
    }

    fn reply(self: *ResponseHandler, comptime fmt: []const u8, args: anytype) !void {
        try self.pending.print(allocator, fmt, args);
    }
};

const ResponseStream = ghostty.Stream(ResponseHandler);

// ─── Terminal handle ────────────────────────────────────

/// Wraps a Ghostty Terminal + VT stream for the JS side.
/// The stream handles parsing of escape sequences, feeding
/// them into the terminal state machine, and buffering replies.
const TerminalHandle = struct {
    terminal: Terminal,
    stream: ResponseStream,
    cols: size.CellCountInt,
    rows: size.CellCountInt,
    title: []const u8,
    progress: ?ProgressReport,
    toasts: std.ArrayList(Toast),
    semantic_marks: std.ArrayList(SemanticMark),
    clipboard_writes: std.ArrayList(ClipboardWrite),
    unhandled: std.ArrayList(UnhandledSequence),
    unhandled_truncated: bool,
    events: EngineEvents,
    paste_selector: ?u8,
};

fn oscNumberOf(content: []const u8) ?[]const u8 {
    var end: usize = 0;
    while (end < content.len and std.ascii.isDigit(content[end])) : (end += 1) {}
    if (end == 0) return null;
    if (end < content.len and content[end] != ';') return null;
    return content[0..end];
}

// ─── Module init ────────────────────────────────────────

comptime {
    napigen.defineModule(initModule);
}

fn initModule(js: *napigen.JsContext, exports: napigen.napi_value) napigen.Error!napigen.napi_value {
    try js.setNamedProperty(exports, "createTerminal", try js.createFunction(createTerminal));
    try js.setNamedProperty(exports, "createAsShipped", try js.createFunction(createAsShipped));
    try js.setNamedProperty(exports, "destroyTerminal", try js.createFunction(destroyTerminal));
    try js.setNamedProperty(exports, "feed", try js.createFunction(feed));
    try js.setNamedProperty(exports, "encodePaste", try js.createFunction(encodePaste));
    try js.setNamedProperty(exports, "encodeKey", try js.createFunction(encodeKey));
    try js.setNamedProperty(exports, "encodeMouse", try js.createFunction(encodeMouse));
    try js.setNamedProperty(exports, "setPixelGeometry", try js.createFunction(setPixelGeometry));
    try js.setNamedProperty(exports, "resize", try js.createFunction(resizeTerm));
    try js.setNamedProperty(exports, "reset", try js.createFunction(resetTerm));
    try js.setNamedProperty(exports, "getText", try js.createFunction(getText));
    try js.setNamedProperty(exports, "getTextRange", try js.createFunction(getTextRange));
    try js.setNamedProperty(exports, "getCell", try js.createFunction(getCell));
    try js.setNamedProperty(exports, "getLine", try js.createFunction(getLine));
    try js.setNamedProperty(exports, "getLines", try js.createFunction(getLines));
    try js.setNamedProperty(exports, "getCursor", try js.createFunction(getCursor));
    try js.setNamedProperty(exports, "getMode", try js.createFunction(getMode));
    try js.setNamedProperty(exports, "getTitle", try js.createFunction(getTitle));
    try js.setNamedProperty(exports, "getCwd", try js.createFunction(getCwd));
    try js.setNamedProperty(exports, "getMouseShape", try js.createFunction(getMouseShape));
    try js.setNamedProperty(exports, "getSemanticMarks", try js.createFunction(getSemanticMarks));
    try js.setNamedProperty(exports, "getCellSemanticType", try js.createFunction(getCellSemanticType));
    try js.setNamedProperty(exports, "getClipboardState", try js.createFunction(getClipboardState));
    try js.setNamedProperty(exports, "getKittyGraphics", try js.createFunction(getKittyGraphics));
    try js.setNamedProperty(exports, "getProgress", try js.createFunction(getProgress));
    try js.setNamedProperty(exports, "getToasts", try js.createFunction(getToasts));
    try js.setNamedProperty(exports, "getUnhandledSequences", try js.createFunction(getUnhandledSequences));
    try js.setNamedProperty(exports, "getEngineEvents", try js.createFunction(getEngineEvents));
    try js.setNamedProperty(exports, "getScrollback", try js.createFunction(getScrollback));
    try js.setNamedProperty(exports, "scrollViewport", try js.createFunction(scrollViewport));
    try js.setNamedProperty(exports, "getDefaultColors", try js.createFunction(getDefaultColors));
    try js.setNamedProperty(exports, "hasResponse", try js.createFunction(hasResponse));
    try js.setNamedProperty(exports, "readResponse", try js.createFunction(readResponse));
    return exports;
}

// ─── Terminal lifecycle ─────────────────────────────────

fn createTerminal(cols: u16, rows: u16, max_scrollback: u32) !*TerminalHandle {
    return initTerminal(.{ .cols = cols, .rows = rows, .max_scrollback_bytes = @as(usize, max_scrollback) }, false);
}

fn createAsShipped(cols: u16, rows: u16, max_scrollback: ?u32) !*TerminalHandle {
    var options: Terminal.Options = .{ .cols = cols, .rows = rows };
    if (max_scrollback) |limit| options.max_scrollback_bytes = @as(usize, limit);
    return initTerminal(options, true);
}

fn initTerminal(options: Terminal.Options, as_shipped: bool) !*TerminalHandle {
    const handle = allocator.create(TerminalHandle) catch return error.OutOfMemory;
    errdefer allocator.destroy(handle);

    handle.terminal = Terminal.init(ghostty.TinyIo.init.io(), allocator, options) catch return error.TerminalCreationFailed;
    errdefer handle.terminal.deinit(allocator);

    handle.title = "";
    handle.progress = null;
    handle.toasts = .empty;
    handle.semantic_marks = .empty;
    handle.clipboard_writes = .empty;
    handle.unhandled = .empty;
    handle.unhandled_truncated = false;
    handle.events = .{};
    handle.paste_selector = null;
    var stream_options: ResponseStream.Options = .{
        .allocator = allocator,
        .osc_unknown_max_bytes = unknown_max_bytes,
        .handler = .{
            .engine = handle.terminal.vtHandler(),
            .as_shipped = as_shipped,
            .title = &handle.title,
            .progress = &handle.progress,
            .toasts = &handle.toasts,
            .semantic_marks = &handle.semantic_marks,
            .clipboard_writes = &handle.clipboard_writes,
            .unhandled = &handle.unhandled,
            .unhandled_truncated = &handle.unhandled_truncated,
            .events = &handle.events,
            .paste_selector = &handle.paste_selector,
        },
    };
    const engine = &stream_options.handler.engine;
    engine.effects.write_pty = ResponseHandler.queueEngineReply;
    engine.effects.size = ResponseHandler.hostSize;
    engine.unknown_sequence = &ResponseHandler.queueUnknownSequence;
    if (as_shipped) {
        engine.effects.device_attributes = ResponseHandler.deviceAttributes;
        engine.effects.color_scheme = ResponseHandler.colorScheme;
        engine.effects.program_status = ResponseHandler.programStatus;
    }
    handle.stream = .init(stream_options);
    handle.cols = options.cols;
    handle.rows = options.rows;

    return handle;
}

fn destroyTerminal(handle: *TerminalHandle) void {
    handle.stream.deinit();
    handle.terminal.deinit(allocator);
    if (handle.title.len > 0) {
        allocator.free(handle.title);
    }
    for (handle.toasts.items) |toast| {
        allocator.free(toast.title);
        allocator.free(toast.body);
    }
    handle.toasts.deinit(allocator);
    for (handle.semantic_marks.items) |mark| {
        if (mark.status.len > 0) allocator.free(mark.status);
    }
    handle.semantic_marks.deinit(allocator);
    for (handle.clipboard_writes.items) |write| allocator.free(write.payload);
    handle.clipboard_writes.deinit(allocator);
    for (handle.unhandled.items) |sequence| allocator.free(sequence.code);
    handle.unhandled.deinit(allocator);
    allocator.destroy(handle);
}

// ─── Feed / resize / reset ──────────────────────────────

fn feed(js: *napigen.JsContext, handle: *TerminalHandle, data_val: napigen.napi_value) !void {
    // Accept both strings and Uint8Array/Buffer from JS.
    // Terminal data is raw bytes (escape sequences + UTF-8 text).
    const napi = napigen.napi;
    const env = js.env;

    // Try to get data as a Node.js Buffer first
    var data_ptr: ?[*]u8 = null;
    var data_len: usize = 0;
    if (napi.napi_get_buffer_info(env, data_val, @ptrCast(&data_ptr), &data_len) == napi.napi_ok) {
        if (data_ptr) |ptr| {
            reading = &handle.stream.handler;
            defer reading = null;
            handle.stream.nextSlice(ptr[0..data_len]);
            return;
        }
    }

    // Try as a typed array (Uint8Array)
    var typed_type: napi.napi_typedarray_type = undefined;
    var typed_len: usize = 0;
    var typed_data: ?*anyopaque = null;
    var typed_buf: napi.napi_value = undefined;
    var typed_offset: usize = 0;
    if (napi.napi_get_typedarray_info(env, data_val, &typed_type, &typed_len, &typed_data, &typed_buf, &typed_offset) == napi.napi_ok) {
        if (typed_data) |ptr| {
            const bytes: [*]u8 = @ptrCast(ptr);
            reading = &handle.stream.handler;
            defer reading = null;
            handle.stream.nextSlice(bytes[0..typed_len]);
            return;
        }
    }

    // Fall back to string
    const str = try js.readString(data_val);
    reading = &handle.stream.handler;
    defer reading = null;
    handle.stream.nextSlice(str);
}

/// Encode input for the existing Terminal without parsing it or touching replies.
fn encodeKey(
    js: *napigen.JsContext,
    handle: *TerminalHandle,
    action: []const u8,
    key_tag: []const u8,
    utf8: []const u8,
    unshifted_codepoint: u32,
    shift: bool,
    ctrl: bool,
    alt: bool,
    super_mod: bool,
) !napigen.napi_value {
    if (unshifted_codepoint > 0x10ffff or
        (unshifted_codepoint >= 0xd800 and unshifted_codepoint <= 0xdfff))
        return error.InvalidKeyScalar;
    const view = try std.unicode.Utf8View.init(utf8);
    var iterator = view.iterator();
    var scalar_count: usize = 0;
    while (iterator.nextCodepoint() != null) scalar_count += 1;
    if (scalar_count > 1 and (shift or ctrl or alt or super_mod))
        return error.ModifiedMultiScalarKey;
    var physical = std.meta.stringToEnum(ghostty.input.Key, key_tag) orelse
        return error.UnknownKeyTag;
    if (physical == .unidentified and scalar_count == 1 and
        unshifted_codepoint >= 0x20 and unshifted_codepoint <= 0x7e)
    {
        physical = ghostty.input.Key.fromASCII(@intCast(unshifted_codepoint)) orelse .unidentified;
    }
    const event: ghostty.input.KeyEvent = .{
        .action = if (std.mem.eql(u8, action, "press"))
            .press
        else if (std.mem.eql(u8, action, "release"))
            .release
        else
            return error.InvalidKeyAction,
        .key = physical,
        .mods = .{ .shift = shift, .ctrl = ctrl, .alt = alt, .super = super_mod },
        .consumed_mods = .{},
        .composing = false,
        .utf8 = utf8,
        .unshifted_codepoint = @intCast(unshifted_codepoint),
    };
    var output = std.Io.Writer.Allocating.init(allocator);
    defer output.deinit();
    try ghostty.input.encodeKey(
        &output.writer,
        event,
        ghostty.input.KeyEncodeOptions.fromTerminal(&handle.terminal),
    );
    return jsBytes(js, output.written());
}

fn encodePaste(js: *napigen.JsContext, handle: *TerminalHandle, value: napigen.napi_value) !napigen.napi_value {
    const napi = napigen.napi;
    var kind: napi.napi_typedarray_type = undefined;
    var length: usize = 0;
    var data: ?*anyopaque = null;
    var buffer: napi.napi_value = undefined;
    var offset: usize = 0;
    try napigen.check(napi.napi_get_typedarray_info(js.env, value, &kind, &length, &data, &buffer, &offset));
    if (kind != napi.napi_uint8_array) return error.InvalidPasteBytes;
    const input: []const u8 = if (length == 0) &.{} else blk: {
        const ptr = data orelse return error.InvalidPasteBytes;
        break :blk @as([*]const u8, @ptrCast(ptr))[0..length];
    };
    const mutable = try allocator.dupe(u8, input);
    defer allocator.free(mutable);

    const parts = ghostty.input.encodePaste(mutable, ghostty.input.PasteOptions.fromTerminal(&handle.terminal));
    var output = std.Io.Writer.Allocating.init(allocator);
    defer output.deinit();
    for (parts) |part| try output.writer.writeAll(part);
    return jsBytes(js, output.written());
}

const MouseInput = struct {
    x: f64,
    y: f64,
    pixelX: ?f64,
    pixelY: ?f64,
    button: []const u8,
    action: []const u8,
    shift: bool,
    ctrl: bool,
    alt: bool,
};

fn encodeMouse(js: *napigen.JsContext, handle: *TerminalHandle, input: MouseInput) !napigen.napi_value {
    const terminal = &handle.terminal;
    if (terminal.flags.mouse_event == .none) return jsBytes(js, &.{});

    const action: ghostty.input.MouseAction = if (std.mem.eql(u8, input.action, "move"))
        .motion
    else
        std.meta.stringToEnum(ghostty.input.MouseAction, input.action) orelse return error.InvalidMouseAction;
    const button: ?ghostty.input.MouseButton = if (std.mem.eql(u8, input.button, "none"))
        null
    else if (std.mem.eql(u8, input.button, "wheelUp"))
        .four
    else if (std.mem.eql(u8, input.button, "wheelDown"))
        .five
    else
        std.meta.stringToEnum(ghostty.input.MouseButton, input.button) orelse return error.InvalidMouseButton;
    if (button == null and action != .motion) return jsBytes(js, &.{});

    const pixel_mode = terminal.flags.mouse_format == .sgr_pixels;
    const cell = if (pixel_mode)
        handle.stream.handler.cell_geometry orelse return error.MissingMousePixelGeometry
    else
        CellGeometry{ .width = 1, .height = 1 };
    const cell_width: f64 = @floatFromInt(cell.width);
    const cell_height: f64 = @floatFromInt(cell.height);
    const cols: f64 = @floatFromInt(terminal.cols);
    const rows: f64 = @floatFromInt(terminal.rows);
    const width = cols * cell_width;
    const height = rows * cell_height;
    // The core uses f32 positions. Refuse values outside the exact integer range.
    const exact_pixel_limit = 1 << 24;
    for ([_]f64{ cell_width, cell_height, width, height }) |dimension| {
        if (!std.math.isFinite(dimension) or dimension < 1 or dimension > exact_pixel_limit or
            @trunc(dimension) != dimension) return error.InvalidMousePixelGeometry;
    }
    if (!std.math.isFinite(input.x) or !std.math.isFinite(input.y) or input.x < 0 or input.y < 0 or
        @trunc(input.x) != input.x or @trunc(input.y) != input.y) return error.InvalidMouseCell;
    if ((input.pixelX == null) != (input.pixelY == null)) return error.InvalidMousePixel;

    // Grid protocols consume cells. SGR pixels are one-based on the wire but zero-based in MouseEvent.
    const x = if (pixel_mode) (input.pixelX orelse input.x * cell_width) + 1 else @min(input.x, cols - 1);
    const y = if (pixel_mode) (input.pixelY orelse input.y * cell_height) + 1 else @min(input.y, rows - 1);
    const max_grid_index = std.math.maxInt(size.CellCountInt);
    if (!std.math.isFinite(x) or !std.math.isFinite(y) or x < 0 or y < 0 or
        (pixel_mode and (x < 1 or y < 1)) or @trunc(x) != x or @trunc(y) != y or
        x > exact_pixel_limit or y > exact_pixel_limit or x / cell_width > max_grid_index or
        y / cell_height > max_grid_index) return error.InvalidMousePixel;

    var options = ghostty.input.MouseEncodeOptions.fromTerminal(terminal, .{
        .screen = .{ .width = @intFromFloat(width), .height = @intFromFloat(height) },
        .cell = .{ .width = @intFromFloat(cell_width), .height = @intFromFloat(cell_height) },
        .padding = .{},
    });
    options.any_button_pressed = button != null and action != .release;
    var output = std.Io.Writer.Allocating.init(allocator);
    defer output.deinit();
    try ghostty.input.encodeMouse(&output.writer, .{
        .action = action,
        .button = button,
        .mods = .{ .shift = input.shift, .ctrl = input.ctrl, .alt = input.alt },
        .pos = .{ .x = @floatCast(x), .y = @floatCast(y) },
    }, options);
    return jsBytes(js, output.written());
}

// ─── Replies ────────────────────────────────────────────

fn hasResponse(handle: *TerminalHandle) bool {
    return handle.stream.handler.pending.items.len > 0;
}

/// Hands every pending reply byte to JS (napigen copies it into a string before the next call)
/// and clears the pending buffer; null when nothing is pending.
fn readResponse(handle: *TerminalHandle) ?[]const u8 {
    const handler = &handle.stream.handler;
    if (handler.pending.items.len == 0) return null;
    std.mem.swap(std.ArrayList(u8), &handler.read, &handler.pending);
    handler.pending.clearRetainingCapacity();
    return handler.read.items;
}

fn setPixelGeometry(handle: *TerminalHandle, width: f64, height: f64) !void {
    for ([_]f64{ width, height }) |value| {
        if (!std.math.isFinite(value) or value < 1 or value > std.math.maxInt(u32) or
            @trunc(value) != value) return error.InvalidPixelGeometry;
    }
    try resizeWithGeometry(handle, handle.cols, handle.rows, .{
        .width = @intFromFloat(width),
        .height = @intFromFloat(height),
    });
}

fn resizeTerm(handle: *TerminalHandle, cols: u16, rows: u16) !void {
    try resizeWithGeometry(handle, cols, rows, handle.stream.handler.cell_geometry);
}

fn resizeWithGeometry(handle: *TerminalHandle, cols: u16, rows: u16, cell: ?CellGeometry) !void {
    if (cell) |dimensions| {
        _ = std.math.mul(u32, cols, dimensions.width) catch return error.InvalidPixelGeometry;
        _ = std.math.mul(u32, rows, dimensions.height) catch return error.InvalidPixelGeometry;
    }
    try handle.terminal.resize(allocator, .{
        .cols = cols,
        .rows = rows,
        .cell_size_px = if (cell) |dimensions| .{ .width = dimensions.width, .height = dimensions.height } else null,
    });
    handle.stream.handler.cell_geometry = cell;
    handle.cols = cols;
    handle.rows = rows;
}

fn resetTerm(handle: *TerminalHandle) void {
    handle.terminal.fullReset();
    handle.stream.handler.program_state = null;
}

// ─── Text extraction ────────────────────────────────────

fn getText(js: *napigen.JsContext, handle: *TerminalHandle) !napigen.napi_value {
    const str = try handle.terminal.screens.active.dumpStringAlloc(allocator, .{ .screen = .{} });
    defer allocator.free(str);
    return js.createString(str);
}

fn getTextRange(js: *napigen.JsContext, handle: *TerminalHandle, start_row: u32, start_col: u16, end_row: u32, end_col: u16) !napigen.napi_value {
    // Zig 0.15: ArrayList is unmanaged, allocator passed to each call
    var result_buf: std.ArrayList(u8) = .empty;
    defer result_buf.deinit(allocator);

    const screen = handle.terminal.screens.active;
    const pages = &screen.pages;
    const total_rows = getScrollback(handle).total_lines;
    if (start_row >= total_rows or start_row > end_row) return js.createString("");
    const last_row = @min(end_row, total_rows - 1);

    var row: u32 = start_row;
    while (row <= last_row) : (row += 1) {
        if (row > start_row) {
            try result_buf.append(allocator, '\n');
        }

        const col_start: u16 = if (row == start_row) start_col else 0;
        const col_end: u16 = @min(if (row == end_row) end_col else handle.cols, handle.cols);

        var col: u16 = col_start;
        while (col < col_end) : (col += 1) {
            const p = pages.pin(.{ .screen = .{ .x = col, .y = row } }) orelse continue;
            const rac = p.rowAndCell();
            const cell = rac.cell;

            try appendCellTextFromCell(&result_buf, cell, p.node.page().*);
        }
    }

    return js.createString(result_buf.items);
}

fn appendCellTextFromCell(buf: *std.ArrayList(u8), cell: *const Cell, page: Page) !void {
    const cp = cell.codepoint();
    if (cp == 0) {
        try buf.append(allocator, ' ');
        return;
    }

    // Encode the base codepoint
    var utf8_buf: [4]u8 = undefined;
    const utf8_len = std.unicode.utf8Encode(cp, &utf8_buf) catch {
        try buf.append(allocator, '?');
        return;
    };
    try buf.appendSlice(allocator, utf8_buf[0..utf8_len]);

    // If this cell has grapheme cluster data, append the extra codepoints
    if (cell.hasGrapheme()) {
        if (page.lookupGrapheme(cell)) |extra_cps| {
            for (extra_cps) |extra_cp| {
                const extra_len = std.unicode.utf8Encode(extra_cp, &utf8_buf) catch continue;
                try buf.appendSlice(allocator, utf8_buf[0..extra_len]);
            }
        }
    }
}

// ─── Cell reading ───────────────────────────────────────

/// Cell data returned to JS as a plain object.
const JsCell = struct {
    text: []const u8,
    fg_r: i16, // -1 = default
    fg_g: i16,
    fg_b: i16,
    bg_r: i16,
    bg_g: i16,
    bg_b: i16,
    ul_r: i16,
    ul_g: i16,
    ul_b: i16,
    bold: bool,
    faint: bool,
    italic: bool,
    underline: i8, // 0=none, 1=single, 2=double, 3=curly, 4=dotted, 5=dashed
    strikethrough: bool,
    inverse: bool,
    hidden: bool,
    blink: bool,
    wide: u8, // 0=narrow, 1=wide, 2=spacer_tail
    hyperlink: ?[]const u8,
    overline: bool,
};

fn readCellAt(js: *napigen.JsContext, handle: *TerminalHandle, row: u32, col: u16) JsCell {
    const screen = handle.terminal.screens.active;
    const pages = &screen.pages;

    // Absolute rows start at the oldest retained page; pin checks columns and stops at the final active row.
    const p = pages.pin(.{ .screen = .{ .x = col, .y = row } }) orelse return defaultCell();
    const rac = p.rowAndCell();
    const cell = rac.cell;
    const page = p.node.page();

    // Extract text (codepoint + grapheme cluster)
    var text_buf: [64]u8 = undefined;
    var text_pos: usize = 0;

    const cp = cell.codepoint();
    if (cp != 0) {
        const utf8_len = std.unicode.utf8Encode(cp, text_buf[0..4]) catch 0;
        text_pos = utf8_len;

        // Append grapheme cluster extra codepoints
        if (cell.hasGrapheme()) {
            if (page.lookupGrapheme(cell)) |extra_cps| {
                for (extra_cps) |extra_cp| {
                    if (text_pos + 4 > text_buf.len) break;
                    const extra_len = std.unicode.utf8Encode(extra_cp, text_buf[text_pos..][0..4]) catch continue;
                    text_pos += extra_len;
                }
            }
        }
    }

    // Extract style
    var fg_r: i16 = -1;
    var fg_g: i16 = -1;
    var fg_b: i16 = -1;
    var bg_r: i16 = -1;
    var bg_g: i16 = -1;
    var bg_b: i16 = -1;
    var ul_r: i16 = -1;
    var ul_g: i16 = -1;
    var ul_b: i16 = -1;
    var bold: bool = false;
    var faint: bool = false;
    var italic: bool = false;
    var underline: i8 = 0;
    var strikethrough: bool = false;
    var inverse: bool = false;
    var hidden: bool = false;
    var blink: bool = false;
    var overline: bool = false;

    if (cell.style_id != 0) {
        const sty = page.styles.get(page.memory, cell.style_id);

        // Extract foreground color
        switch (sty.fg_color.value()) {
            .rgb => |rgb| {
                fg_r = rgb.r;
                fg_g = rgb.g;
                fg_b = rgb.b;
            },
            .palette => |idx| {
                // Resolve palette color to RGB
                const rgb = handle.terminal.colors.palette.current[idx];
                fg_r = rgb.r;
                fg_g = rgb.g;
                fg_b = rgb.b;
            },
            .none => {},
        }

        // Extract background color
        switch (sty.bg_color.value()) {
            .rgb => |rgb| {
                bg_r = rgb.r;
                bg_g = rgb.g;
                bg_b = rgb.b;
            },
            .palette => |idx| {
                const rgb = handle.terminal.colors.palette.current[idx];
                bg_r = rgb.r;
                bg_g = rgb.g;
                bg_b = rgb.b;
            },
            .none => {},
        }

        switch (sty.underline_color.value()) {
            .rgb => |rgb| {
                ul_r = rgb.r;
                ul_g = rgb.g;
                ul_b = rgb.b;
            },
            .palette => |idx| {
                const rgb = handle.terminal.colors.palette.current[idx];
                ul_r = rgb.r;
                ul_g = rgb.g;
                ul_b = rgb.b;
            },
            .none => {},
        }

        // Extract style flags
        bold = sty.flags.bold;
        faint = sty.flags.faint;
        italic = sty.flags.italic;
        underline = @intCast(@intFromEnum(sty.flags.underline));
        strikethrough = sty.flags.strikethrough;
        inverse = sty.flags.inverse;
        hidden = sty.flags.invisible;
        blink = sty.flags.blink;
        overline = sty.flags.overline;
    } else {
        // Handle bg-only cells (content_tag == .bg_color_palette or .bg_color_rgb)
        switch (cell.content_tag) {
            .bg_color_palette => {
                const idx = cell.content.color_palette.data;
                const rgb = handle.terminal.colors.palette.current[idx];
                bg_r = rgb.r;
                bg_g = rgb.g;
                bg_b = rgb.b;
            },
            .bg_color_rgb => {
                const rgb = cell.content.color_rgb;
                bg_r = rgb.r;
                bg_g = rgb.g;
                bg_b = rgb.b;
            },
            else => {},
        }
    }

    // Wide status
    const wide_val: u8 = switch (cell.wide) {
        .narrow => 0,
        .wide => 1,
        .spacer_tail => 2,
        .spacer_head => 0, // treated as narrow for our purposes
    };

    const text = if (text_pos > 0) blk: {
        const t = js.arena.allocator().alloc(u8, text_pos) catch break :blk "";
        @memcpy(t, text_buf[0..text_pos]);
        break :blk t;
    } else "";

    return .{
        .text = text,
        .fg_r = fg_r,
        .fg_g = fg_g,
        .fg_b = fg_b,
        .bg_r = bg_r,
        .bg_g = bg_g,
        .bg_b = bg_b,
        .ul_r = ul_r,
        .ul_g = ul_g,
        .ul_b = ul_b,
        .bold = bold,
        .faint = faint,
        .italic = italic,
        .underline = underline,
        .strikethrough = strikethrough,
        .inverse = inverse,
        .hidden = hidden,
        .blink = blink,
        .wide = wide_val,
        // napigen copies the page-owned URI into a JS string during this synchronous read.
        .hyperlink = if (page.lookupHyperlink(cell)) |id|
            page.hyperlink_set.get(page.memory, id).uri.slice(page.memory)
        else
            null,
        .overline = overline,
    };
}

fn defaultCell() JsCell {
    return .{
        .text = "",
        .fg_r = -1,
        .fg_g = -1,
        .fg_b = -1,
        .bg_r = -1,
        .bg_g = -1,
        .bg_b = -1,
        .ul_r = -1,
        .ul_g = -1,
        .ul_b = -1,
        .bold = false,
        .faint = false,
        .italic = false,
        .underline = 0,
        .strikethrough = false,
        .inverse = false,
        .hidden = false,
        .blink = false,
        .wide = 0,
        .hyperlink = null,
        .overline = false,
    };
}

fn getCell(js: *napigen.JsContext, handle: *TerminalHandle, row: u32, col: u16) JsCell {
    return readCellAt(js, handle, row, col);
}

fn getLine(js: *napigen.JsContext, handle: *TerminalHandle, row: u32) !napigen.napi_value {
    const arr = try js.createArrayWithLength(handle.cols);
    for (0..handle.cols) |col| {
        const cell = readCellAt(js, handle, row, @intCast(col));
        try js.setElement(arr, @intCast(col), try js.write(cell));
    }
    return arr;
}

fn getLines(js: *napigen.JsContext, handle: *TerminalHandle) !napigen.napi_value {
    const total_rows = getScrollback(handle).total_lines;
    const arr = try js.createArrayWithLength(total_rows);
    for (0..total_rows) |row| {
        const line = try getLine(js, handle, @intCast(row));
        try js.setElement(arr, @intCast(row), line);
    }
    return arr;
}

// ─── Cursor ─────────────────────────────────────────────

const JsCursor = struct {
    x: u16,
    y: u16,
    visible: bool,
    style: u8, // 0=bar, 1=block, 2=underline, 3=block_hollow
};

fn getCursor(handle: *TerminalHandle) JsCursor {
    const screen = handle.terminal.screens.active;
    const cursor = &screen.cursor;

    const cursor_style: u8 = switch (cursor.cursor_style) {
        .bar => 0,
        .block => 1,
        .underline => 2,
        .block_hollow => 3,
    };

    return .{
        .x = cursor.x,
        .y = cursor.y,
        .visible = handle.terminal.modes.get(.cursor_visible),
        .style = cursor_style,
    };
}

// ─── Modes ──────────────────────────────────────────────

fn getMode(handle: *TerminalHandle, mode_name: []const u8) ?bool {
    if (std.mem.eql(u8, mode_name, "altScreen")) {
        return handle.terminal.modes.get(.alt_screen) or
            handle.terminal.modes.get(.alt_screen_save_cursor_clear_enter);
    }
    if (std.mem.eql(u8, mode_name, "cursorVisible")) return handle.terminal.modes.get(.cursor_visible);
    if (std.mem.eql(u8, mode_name, "bracketedPaste")) return handle.terminal.modes.get(.bracketed_paste);
    if (std.mem.eql(u8, mode_name, "applicationCursor")) return handle.terminal.modes.get(.cursor_keys);
    if (std.mem.eql(u8, mode_name, "applicationKeypad")) return handle.terminal.modes.get(.keypad_keys);
    if (std.mem.eql(u8, mode_name, "autoWrap")) return handle.terminal.modes.get(.wraparound);
    if (std.mem.eql(u8, mode_name, "mouseTracking")) return handle.terminal.flags.mouse_event != .none;
    if (std.mem.eql(u8, mode_name, "focusTracking")) return handle.terminal.modes.get(.focus_event);
    if (std.mem.eql(u8, mode_name, "originMode")) return handle.terminal.modes.get(.origin);
    if (std.mem.eql(u8, mode_name, "insertMode")) return handle.terminal.modes.get(.insert);
    if (std.mem.eql(u8, mode_name, "reverseVideo")) return handle.terminal.modes.get(.reverse_colors);
    if (std.mem.eql(u8, mode_name, "altScroll")) return handle.terminal.modes.get(.mouse_alternate_scroll);
    if (std.mem.eql(u8, mode_name, "syncOutput")) return handle.terminal.modes.get(.synchronized_output);
    if (std.mem.eql(u8, mode_name, "colorSchemeReporting")) return handle.terminal.modes.get(.report_color_scheme);
    if (std.mem.eql(u8, mode_name, "smoothScroll")) return handle.terminal.modes.get(.slow_scroll);
    return null;
}

// ─── Title ──────────────────────────────────────────────

fn getTitle(handle: *TerminalHandle) []const u8 {
    if (handle.stream.handler.as_shipped) return handle.terminal.getTitle() orelse "";
    return handle.title;
}

fn getCwd(handle: *TerminalHandle) ?[]const u8 {
    return handle.terminal.getPwd();
}

fn getMouseShape(handle: *TerminalHandle) []const u8 {
    return @tagName(handle.terminal.mouse_shape);
}

fn getKittyGraphics() bool {
    return ghostty_options.kitty_graphics;
}

fn getCellSemanticType(handle: *TerminalHandle, row: u32, col: u32) ![]const u8 {
    if (col >= handle.cols) return error.CellOutOfBounds;
    const pages = &handle.terminal.screens.active.pages;
    const pin = pages.pin(.{ .screen = .{ .x = @intCast(col), .y = row } }) orelse return error.CellOutOfBounds;
    return @tagName(pin.rowAndCell().cell.semantic_content);
}

fn getSemanticMarks(js: *napigen.JsContext, handle: *TerminalHandle) !napigen.napi_value {
    const arr = try js.createArrayWithLength(@intCast(handle.semantic_marks.items.len));
    for (handle.semantic_marks.items, 0..) |mark, index| {
        const value = if (mark.kind == .command_end)
            try js.write(.{ .type = @as([]const u8, "command-end"), .rawStatus = mark.status })
        else
            try js.write(.{ .type = @tagName(mark.kind), .startRow = mark.row, .startCol = mark.col });
        try js.setElement(arr, @intCast(index), value);
    }
    return arr;
}

fn getClipboardState(js: *napigen.JsContext, handle: *TerminalHandle) !napigen.napi_value {
    const result = try js.createObject();
    const writes = try js.createArrayWithLength(@intCast(handle.clipboard_writes.items.len));
    for (handle.clipboard_writes.items, 0..) |write, index| {
        const selector = [_]u8{write.selector};
        try js.setElement(writes, @intCast(index), try js.write(.{ .selector = @as([]const u8, &selector), .payload = write.payload }));
    }
    try js.setNamedProperty(result, "writes", writes);
    if (handle.paste_selector) |selector| {
        const bytes = [_]u8{selector};
        try js.setNamedProperty(result, "pasteSelector", try js.write(@as([]const u8, &bytes)));
    }
    return result;
}

// ─── Progress ───────────────────────────────────────────

/// The stored report for JS: `reported` false means never reported; `value` -1 means the engine stored no
/// progress (its ?u8 is null), so the mapping back to number | null is one-to-one.
const JsProgress = struct {
    reported: bool,
    state: i32,
    value: i16,
};

fn getProgress(handle: *TerminalHandle) JsProgress {
    const report = handle.progress orelse return .{ .reported = false, .state = -1, .value = -1 };
    return .{
        .reported = true,
        .state = @intFromEnum(report.state),
        .value = if (report.progress) |progress| progress else -1,
    };
}

// ─── Toasts ─────────────────────────────────────────────

/// Every stored toast, in order, as fresh JS objects; the engine's strings are copied, never shared.
fn getToasts(js: *napigen.JsContext, handle: *TerminalHandle) !napigen.napi_value {
    const arr = try js.createArrayWithLength(@intCast(handle.toasts.items.len));
    for (handle.toasts.items, 0..) |toast, index| {
        try js.setElement(arr, @intCast(index), try js.write(toast));
    }
    return arr;
}

const JsUnhandledSequence = struct {
    kind: []const u8,
    code: []const u8,
};

const JsEngineEvent = struct {
    name: []const u8,
    count: u32,
};

fn getEngineEvents(js: *napigen.JsContext, handle: *TerminalHandle) !napigen.napi_value {
    var names: u32 = 0;
    const arr = try js.createArrayWithLength(0);
    for (std.enums.values(StreamAction.Tag)) |tag| {
        const count = handle.events.actions.get(tag);
        if (count == 0) continue;
        try js.setElement(arr, names, try js.write(JsEngineEvent{ .name = @tagName(tag), .count = count }));
        names += 1;
    }
    if (handle.events.special_colors > 0) {
        try js.setElement(arr, names, try js.write(JsEngineEvent{ .name = "color_operation.special", .count = handle.events.special_colors }));
    }
    return arr;
}

fn getUnhandledSequences(js: *napigen.JsContext, handle: *TerminalHandle) !napigen.napi_value {
    if (handle.unhandled_truncated) return error.UnknownSequenceListTruncated;
    const arr = try js.createArrayWithLength(@intCast(handle.unhandled.items.len));
    for (handle.unhandled.items, 0..) |sequence, index| {
        try js.setElement(arr, @intCast(index), try js.write(JsUnhandledSequence{ .kind = sequence.kind, .code = sequence.code }));
    }
    return arr;
}

// ─── Scrollback ─────────────────────────────────────────

const JsScrollback = struct {
    viewport_offset: u32,
    total_lines: u32,
    screen_lines: u16,
};

fn getScrollback(handle: *TerminalHandle) JsScrollback {
    const screen = handle.terminal.screens.active;
    const pages = &screen.pages;

    // Calculate viewport offset: distance from viewport top to active area top
    const viewport_tl = pages.getTopLeft(.viewport);

    // Count rows between viewport and active area top
    var offset: u32 = 0;
    if (pages.pointFromPin(.active, viewport_tl)) |_| {
        // viewport is within or at the active area — no scrollback offset
        offset = 0;
    } else {
        // viewport is in scrollback — count rows from viewport to active
        var pin = viewport_tl;
        while (pin.down(1)) |next| {
            if (pages.pointFromPin(.active, next) != null) break;
            offset += 1;
            pin = next;
        }
        offset += 1; // include the starting row
    }

    // Total lines = all rows in the screen (scrollback + active)
    const screen_tl = pages.getTopLeft(.screen);
    var total: u32 = 1;
    {
        var pin = screen_tl;
        while (pin.down(1)) |next| {
            total += 1;
            pin = next;
        }
    }

    return .{
        .viewport_offset = offset,
        .total_lines = total,
        .screen_lines = handle.rows,
    };
}

fn scrollViewport(handle: *TerminalHandle, delta: i32) void {
    handle.terminal.scrollViewport(.{ .delta = @as(isize, delta) });
}

// ─── Colors ─────────────────────────────────────────────

const JsColors = struct {
    fg_r: i16,
    fg_g: i16,
    fg_b: i16,
    bg_r: i16,
    bg_g: i16,
    bg_b: i16,
    cursor_r: i16,
    cursor_g: i16,
    cursor_b: i16,
};

fn getDefaultColors(handle: *TerminalHandle) JsColors {
    const fg = handle.terminal.colors.foreground.get();
    const bg = handle.terminal.colors.background.get();
    const cursor = handle.terminal.colors.cursor.get();

    return .{
        .fg_r = if (fg) |rgb| rgb.r else -1,
        .fg_g = if (fg) |rgb| rgb.g else -1,
        .fg_b = if (fg) |rgb| rgb.b else -1,
        .bg_r = if (bg) |rgb| rgb.r else -1,
        .bg_g = if (bg) |rgb| rgb.g else -1,
        .bg_b = if (bg) |rgb| rgb.b else -1,
        .cursor_r = if (cursor) |rgb| rgb.r else -1,
        .cursor_g = if (cursor) |rgb| rgb.g else -1,
        .cursor_b = if (cursor) |rgb| rgb.b else -1,
    };
}
