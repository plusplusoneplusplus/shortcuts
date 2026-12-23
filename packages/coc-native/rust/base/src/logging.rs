//! Pino-compatible JSON logging on top of `tracing`.
//!
//! The CoC server logs through pino (`packages/coc/src/pino-setup.ts`), and
//! coc-core's `Logger` is adapted onto it by forge's `createPinoAdapter`, which
//! logs `logger.info({ category }, message)`. [`PinoLayer`] writes the same
//! newline-delimited JSON, byte for byte where Rust can know the values:
//!
//! ```text
//! {"level":30,"time":1700000000000,"pid":4242,"hostname":"devbox","store":"coc-service","category":"Git","msg":"fetched"}
//! ```
//!
//! Field order follows pino's `asJson`: `level`, `time`, the root bindings
//! (`pid`, `hostname`, then `name` when set), child bindings (here: extra
//! [`PinoConfig::bindings`], then the fields of each open span, outermost
//! first), the event's own fields, and `msg` last. Fields with no value are
//! skipped, a `msg` is only written when the event has a message, and
//! duplicate keys are kept, all as pino does.
//!
//! Levels use pino's numbers: trace 10, debug 20, info 30, warn 40, error 50
//! (`fatal` 60 has no `tracing` level). Errors recorded as fields
//! (`error = &err as &dyn Error`) are written in the shape of
//! `pino.stdSerializers.err`; see [`PinoLayer`] for details.

use std::error::Error as StdError;
use std::fmt::{self, Write as _};
use std::io::{self, Write};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use tracing::field::{Field, Visit};
use tracing::level_filters::LevelFilter;
use tracing::span::{Attributes, Id, Record};
use tracing::{Event, Level, Subscriber};
use tracing_subscriber::layer::{Context, SubscriberExt};
use tracing_subscriber::registry::LookupSpan;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::Layer;

use crate::errors::CocError;

/// coc-core's `LogCategory` values, logged as the `category` field.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogCategory {
    /// AI Service operations (Copilot SDK, sessions).
    Ai,
    /// Map-reduce operations.
    MapReduce,
    /// Pipeline execution.
    Pipeline,
    /// Utility operations.
    Utils,
    /// General operations.
    General,
    /// Task management operations.
    Tasks,
    /// Git operations.
    Git,
    /// Memory system operations.
    Memory,
    /// Azure DevOps operations.
    Ado,
    /// MCP (Model Context Protocol) operations.
    Mcp,
}

impl LogCategory {
    /// The string the TypeScript enum uses.
    pub const fn as_str(self) -> &'static str {
        match self {
            LogCategory::Ai => "AI Service",
            LogCategory::MapReduce => "Map-Reduce",
            LogCategory::Pipeline => "Pipeline",
            LogCategory::Utils => "Utils",
            LogCategory::General => "General",
            LogCategory::Tasks => "Tasks",
            LogCategory::Git => "Git",
            LogCategory::Memory => "Memory",
            LogCategory::Ado => "ADO",
            LogCategory::Mcp => "MCP",
        }
    }
}

impl fmt::Display for LogCategory {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// pino's numeric level for a `tracing` level.
pub const fn pino_level(level: &Level) -> u8 {
    match *level {
        Level::TRACE => 10,
        Level::DEBUG => 20,
        Level::INFO => 30,
        Level::WARN => 40,
        Level::ERROR => 50,
    }
}

/// Parse a pino level name (`trace`..`fatal`, `silent`) into a filter, as
/// `--log-level` and the config file's `logging.level` accept. `fatal` maps
/// to `ERROR`, the closest `tracing` level.
pub fn parse_pino_level(name: &str) -> Option<LevelFilter> {
    Some(match name {
        "trace" => LevelFilter::TRACE,
        "debug" => LevelFilter::DEBUG,
        "info" => LevelFilter::INFO,
        "warn" => LevelFilter::WARN,
        "error" | "fatal" => LevelFilter::ERROR,
        "silent" => LevelFilter::OFF,
        _ => return None,
    })
}

/// Clock returning milliseconds since the Unix epoch (`Date.now()`).
pub type Clock = Arc<dyn Fn() -> u64 + Send + Sync>;

/// Destination for log lines; each line is written with a single `write_all`.
pub type SharedWriter = Arc<Mutex<dyn Write + Send>>;

fn system_clock() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// `os.hostname()`.
pub fn hostname() -> String {
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        // SAFETY: the buffer is valid for `buf.len()` bytes; gethostname
        // writes at most that many and we read only up to the first NUL.
        let rc = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) };
        if rc == 0 {
            let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
            return String::from_utf8_lossy(&buf[..end]).into_owned();
        }
        String::new()
    }
    // The DNS name, like Node: `COMPUTERNAME` is cut to 15 letters, all capitals.
    #[cfg(windows)]
    {
        #[link(name = "kernel32")]
        extern "system" {
            fn GetComputerNameExW(kind: i32, name: *mut u16, length: *mut u32) -> i32;
        }
        const DNS_HOST_NAME: i32 = 1;
        let mut name = [0u16; 256];
        let mut length = name.len() as u32;
        // SAFETY: `length` is the buffer's size on the way in, and on success
        // the number of units written before the closing NUL.
        let done = unsafe { GetComputerNameExW(DNS_HOST_NAME, name.as_mut_ptr(), &mut length) };
        if done == 0 {
            return String::new();
        }
        String::from_utf16_lossy(&name[..length as usize])
    }
}

/// Configuration for [`PinoLayer`]. `Default` gives pino's defaults: the
/// real pid and hostname, no name, wall-clock time, stderr.
#[derive(Clone)]
pub struct PinoConfig {
    /// `pid` binding; `None` omits it (pino's `base: null` drops both).
    pub pid: Option<u32>,
    /// `hostname` binding; `None` omits it.
    pub hostname: Option<String>,
    /// pino's `name` option, written after `pid`/`hostname`.
    pub name: Option<String>,
    /// Child bindings in order, like `root.child({ store: 'coc-service' })`.
    /// Values are JSON.
    pub bindings: Vec<(String, serde_json::Value)>,
    /// Time source.
    pub clock: Clock,
    /// Where lines go.
    pub writer: SharedWriter,
}

impl Default for PinoConfig {
    fn default() -> Self {
        Self {
            pid: Some(std::process::id()),
            hostname: Some(hostname()),
            name: None,
            bindings: Vec::new(),
            clock: Arc::new(system_clock),
            writer: Arc::new(Mutex::new(io::stderr())),
        }
    }
}

impl fmt::Debug for PinoConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PinoConfig")
            .field("pid", &self.pid)
            .field("hostname", &self.hostname)
            .field("name", &self.name)
            .field("bindings", &self.bindings)
            .finish_non_exhaustive()
    }
}

impl PinoConfig {
    /// Add a child binding (`.child({ key: value })`).
    pub fn binding(mut self, key: impl Into<String>, value: impl Into<serde_json::Value>) -> Self {
        self.bindings.push((key.into(), value.into()));
        self
    }
}

/// The `tracing` layer that writes pino JSON lines.
///
/// Field values map to JSON as `JSON.stringify` would print them: strings,
/// integers, booleans, finite floats (non-finite ones become `null`), and
/// anything recorded with `?`/`%` as a string of its formatted text. The
/// message is the `message` field. An error field becomes
/// `{"type", "message", "stack", ...}` like `pino.stdSerializers.err`: `type`
/// is `"PipelineCoreError"` for a [`CocError`] (which also gets `name`,
/// `code` and non-empty `meta`) and `"Error"` otherwise; `message` appends
/// each source as `": <source>"`, the way pino folds `cause` in; Rust has no
/// stack, so `stack` is the `"<type>: <message>"` header line a V8 stack
/// starts with.
pub struct PinoLayer {
    prefix: String,
    clock: Clock,
    writer: SharedWriter,
}

impl PinoLayer {
    /// Build a layer from a config.
    pub fn new(config: PinoConfig) -> Self {
        let mut prefix = String::new();
        if let Some(pid) = config.pid {
            let _ = write!(prefix, ",\"pid\":{pid}");
        }
        if let Some(host) = &config.hostname {
            push_key(&mut prefix, "hostname");
            push_json_str(&mut prefix, host);
        }
        if let Some(name) = &config.name {
            push_key(&mut prefix, "name");
            push_json_str(&mut prefix, name);
        }
        for (k, v) in &config.bindings {
            push_key(&mut prefix, k);
            prefix.push_str(&v.to_string());
        }
        Self { prefix, clock: config.clock, writer: config.writer }
    }
}

/// Rendered span fields (pino chindings), kept in the span's extensions.
struct SpanBindings(String);

impl<S> Layer<S> for PinoLayer
where
    S: Subscriber + for<'a> LookupSpan<'a>,
{
    fn on_new_span(&self, attrs: &Attributes<'_>, id: &Id, ctx: Context<'_, S>) {
        let mut visitor = JsonFields::default();
        attrs.record(&mut visitor);
        if let Some(span) = ctx.span(id) {
            span.extensions_mut().insert(SpanBindings(visitor.props));
        }
    }

    fn on_record(&self, id: &Id, values: &Record<'_>, ctx: Context<'_, S>) {
        let mut visitor = JsonFields::default();
        values.record(&mut visitor);
        if let Some(span) = ctx.span(id) {
            if let Some(b) = span.extensions_mut().get_mut::<SpanBindings>() {
                b.0.push_str(&visitor.props);
            }
        }
    }

    fn on_event(&self, event: &Event<'_>, ctx: Context<'_, S>) {
        let mut line = String::with_capacity(256);
        let _ = write!(
            line,
            "{{\"level\":{},\"time\":{}",
            pino_level(event.metadata().level()),
            (self.clock)()
        );
        line.push_str(&self.prefix);
        if let Some(scope) = ctx.event_scope(event) {
            for span in scope.from_root() {
                if let Some(b) = span.extensions().get::<SpanBindings>() {
                    line.push_str(&b.0);
                }
            }
        }
        let mut visitor = JsonFields::default();
        event.record(&mut visitor);
        line.push_str(&visitor.props);
        if let Some(msg) = &visitor.message {
            push_key(&mut line, "msg");
            push_json_str(&mut line, msg);
        }
        line.push_str("}\n");
        if let Ok(mut w) = self.writer.lock() {
            // Logging is best-effort, as in pino-setup.ts: never fail the caller.
            let _ = w.write_all(line.as_bytes());
            let _ = w.flush();
        }
    }
}

/// Install a global subscriber writing pino JSON at `level`. Errors if a
/// global subscriber is already set.
pub fn init(
    config: PinoConfig,
    level: LevelFilter,
) -> Result<(), tracing_subscriber::util::TryInitError> {
    tracing_subscriber::registry().with(PinoLayer::new(config).with_filter(level)).try_init()
}

fn push_key(out: &mut String, key: &str) {
    out.push(',');
    push_json_str(out, key);
    out.push(':');
}

fn push_json_str(out: &mut String, s: &str) {
    // serde_json escapes exactly as JSON.stringify does for valid UTF-8:
    // `\"`, `\\`, `\b\f\n\r\t`, other C0 controls as lowercase `\u00xx`.
    out.push_str(&serde_json::Value::String(s.to_owned()).to_string());
}

/// `Number.prototype.toString` for a double, as `JSON.stringify` prints it:
/// shortest round-trip digits (from serde_json) laid out with the
/// ECMAScript `Number::toString` rules.
fn push_js_number(out: &mut String, v: f64) {
    if !v.is_finite() {
        out.push_str("null");
        return;
    }
    if v == 0.0 {
        out.push('0');
        return;
    }
    if v < 0.0 {
        out.push('-');
    }
    let repr = serde_json::Number::from_f64(v.abs()).map(|n| n.to_string()).unwrap_or_default();
    // Split serde_json's output into significant digits and a decimal exponent.
    let (mantissa, exp) = match repr.find(['e', 'E']) {
        Some(i) => (&repr[..i], repr[i + 1..].parse::<i32>().unwrap_or(0)),
        None => (repr.as_str(), 0),
    };
    let (int_part, frac_part) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let frac_part = frac_part.trim_end_matches('0');
    let all = format!("{int_part}{frac_part}");
    let lead = all.len() - all.trim_start_matches('0').len();
    let digits = all.trim_start_matches('0');
    // value = 0.<digits> * 10^n
    let n = int_part.len() as i32 - lead as i32 + exp;
    let k = digits.len() as i32;
    if k <= n && n <= 21 {
        out.push_str(digits);
        out.extend(std::iter::repeat_n('0', (n - k) as usize));
    } else if 0 < n && n <= 21 {
        out.push_str(&digits[..n as usize]);
        out.push('.');
        out.push_str(&digits[n as usize..]);
    } else if -6 < n && n <= 0 {
        out.push_str("0.");
        out.extend(std::iter::repeat_n('0', (-n) as usize));
        out.push_str(digits);
    } else {
        out.push_str(&digits[..1]);
        if k > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        let e = n - 1;
        let _ = write!(out, "e{}{}", if e < 0 { '-' } else { '+' }, e.abs());
    }
}

#[derive(Default)]
struct JsonFields {
    props: String,
    message: Option<String>,
}

impl JsonFields {
    fn key(&mut self, field: &Field) {
        push_key(&mut self.props, field.name());
    }
}

impl Visit for JsonFields {
    fn record_f64(&mut self, field: &Field, value: f64) {
        self.key(field);
        push_js_number(&mut self.props, value);
    }

    fn record_i64(&mut self, field: &Field, value: i64) {
        self.key(field);
        let _ = write!(self.props, "{value}");
    }

    fn record_u64(&mut self, field: &Field, value: u64) {
        self.key(field);
        let _ = write!(self.props, "{value}");
    }

    fn record_i128(&mut self, field: &Field, value: i128) {
        self.key(field);
        let _ = write!(self.props, "{value}");
    }

    fn record_u128(&mut self, field: &Field, value: u128) {
        self.key(field);
        let _ = write!(self.props, "{value}");
    }

    fn record_bool(&mut self, field: &Field, value: bool) {
        self.key(field);
        self.props.push_str(if value { "true" } else { "false" });
    }

    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "message" {
            self.message = Some(value.to_owned());
            return;
        }
        self.key(field);
        push_json_str(&mut self.props, value);
    }

    fn record_error(&mut self, field: &Field, value: &(dyn StdError + 'static)) {
        self.key(field);
        push_err(&mut self.props, value);
    }

    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        let text = format!("{value:?}");
        if field.name() == "message" {
            self.message = Some(text);
            return;
        }
        self.key(field);
        push_json_str(&mut self.props, &text);
    }
}

/// `pino.stdSerializers.err` for a Rust error (see [`PinoLayer`]).
fn push_err(out: &mut String, err: &(dyn StdError + 'static)) {
    let coc = err.downcast_ref::<CocError>();
    let ty = if coc.is_some() { "PipelineCoreError" } else { "Error" };
    let mut message = err.to_string();
    let mut source = err.source();
    while let Some(s) = source {
        let _ = write!(message, ": {s}");
        source = s.source();
    }
    out.push_str("{\"type\":");
    push_json_str(out, ty);
    out.push_str(",\"message\":");
    push_json_str(out, &message);
    out.push_str(",\"stack\":");
    push_json_str(out, &format!("{ty}: {}", err));
    if let Some(coc) = coc {
        out.push_str(",\"name\":\"PipelineCoreError\",\"code\":");
        push_json_str(out, coc.error_code().as_str());
        if let Some(meta) = coc.meta_json() {
            out.push_str(",\"meta\":");
            out.push_str(&meta);
        }
    }
    out.push('}');
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::errors::ErrorCode;
    use tracing::subscriber::with_default;

    #[derive(Clone, Default)]
    struct Buf(Arc<Mutex<Vec<u8>>>);

    impl Write for Buf {
        fn write(&mut self, b: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(b);
            Ok(b.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    fn capture(config: PinoConfig, level: LevelFilter, f: impl FnOnce()) -> String {
        let buf = Buf::default();
        let config = PinoConfig { writer: Arc::new(Mutex::new(buf.clone())), ..config };
        let subscriber =
            tracing_subscriber::registry().with(PinoLayer::new(config).with_filter(level));
        with_default(subscriber, f);
        let bytes = buf.0.lock().unwrap().clone();
        String::from_utf8(bytes).unwrap()
    }

    fn fixed() -> PinoConfig {
        PinoConfig {
            pid: Some(4242),
            hostname: Some("devbox".into()),
            clock: Arc::new(|| 1_700_000_000_000),
            ..PinoConfig::default()
        }
    }

    // Golden lines below are what pino 9 writes for the same calls, given
    // `Date.now() === 1700000000000`, `process.pid === 4242` and
    // `os.hostname() === 'devbox'`.

    #[test]
    fn golden_root_info() {
        // pino().info('Server started')
        let out = capture(fixed(), LevelFilter::TRACE, || tracing::info!("Server started"));
        assert_eq!(
            out,
            "{\"level\":30,\"time\":1700000000000,\"pid\":4242,\"hostname\":\"devbox\",\"msg\":\"Server started\"}\n"
        );
    }

    #[test]
    fn golden_pino_adapter_with_store_child() {
        // createPinoAdapter(root.child({ store: 'ai-service' })).warn('Git', 'fetch slow')
        // => child.warn({ category: 'Git' }, 'fetch slow')
        let cfg = fixed().binding("store", "ai-service");
        let out = capture(cfg, LevelFilter::TRACE, || {
            tracing::warn!(category = LogCategory::Git.as_str(), "fetch slow")
        });
        assert_eq!(
            out,
            "{\"level\":40,\"time\":1700000000000,\"pid\":4242,\"hostname\":\"devbox\",\"store\":\"ai-service\",\"category\":\"Git\",\"msg\":\"fetch slow\"}\n"
        );
    }

    #[test]
    fn golden_name_spans_and_object_fields() {
        // pino({ name: 'coc' }).child({ store: 'coc-service' })
        //   .child({ component: 'claude-sdk' })
        //   .debug({ url: 'http://x', port: 4000, ok: true, ratio: 0.5, n: 2 }, 'Listening "now"\n')
        let cfg =
            PinoConfig { name: Some("coc".into()), ..fixed() }.binding("store", "coc-service");
        let out = capture(cfg, LevelFilter::TRACE, || {
            let span = tracing::debug_span!("ignored-name", component = "claude-sdk");
            let _g = span.enter();
            tracing::debug!(
                url = "http://x",
                port = 4000,
                ok = true,
                ratio = 0.5,
                n = 2.0,
                "Listening \"now\"\n"
            );
        });
        assert_eq!(
            out,
            "{\"level\":20,\"time\":1700000000000,\"pid\":4242,\"hostname\":\"devbox\",\"name\":\"coc\",\"store\":\"coc-service\",\"component\":\"claude-sdk\",\"url\":\"http://x\",\"port\":4000,\"ok\":true,\"ratio\":0.5,\"n\":2,\"msg\":\"Listening \\\"now\\\"\\n\"}\n"
        );
    }

    #[test]
    fn golden_error_field() {
        // logger.error({ category: 'Pipeline', err: new PipelineCoreError('csv failed',
        //   { code: 'CSV_PARSE_ERROR', meta: { line: 3 } }) }, 'run failed')
        // (stack trimmed to its header line, which is all Rust can produce)
        let err = CocError::with_code(ErrorCode::CsvParseError, "csv failed").meta("line", 3);
        let out = capture(fixed(), LevelFilter::TRACE, || {
            tracing::error!(category = "Pipeline", err = &err as &dyn StdError, "run failed")
        });
        assert_eq!(
            out,
            "{\"level\":50,\"time\":1700000000000,\"pid\":4242,\"hostname\":\"devbox\",\"category\":\"Pipeline\",\"err\":{\"type\":\"PipelineCoreError\",\"message\":\"csv failed\",\"stack\":\"PipelineCoreError: csv failed\",\"name\":\"PipelineCoreError\",\"code\":\"CSV_PARSE_ERROR\",\"meta\":{\"line\":3}},\"msg\":\"run failed\"}\n"
        );
    }

    #[test]
    fn error_message_folds_in_causes() {
        let err = CocError::wrap("outer", io::Error::other("inner"), None);
        let out = capture(
            PinoConfig { pid: None, hostname: None, ..fixed() },
            LevelFilter::TRACE,
            || tracing::error!(err = &err as &dyn StdError),
        );
        assert_eq!(
            out,
            "{\"level\":50,\"time\":1700000000000,\"err\":{\"type\":\"PipelineCoreError\",\"message\":\"outer: inner\",\"stack\":\"PipelineCoreError: outer\",\"name\":\"PipelineCoreError\",\"code\":\"UNKNOWN\"}}\n"
        );
        let plain = io::Error::other("disk");
        let out = capture(
            PinoConfig { pid: None, hostname: None, ..fixed() },
            LevelFilter::TRACE,
            || tracing::warn!(err = &plain as &dyn StdError, "x"),
        );
        assert!(out.contains(
            "\"err\":{\"type\":\"Error\",\"message\":\"disk\",\"stack\":\"Error: disk\"}"
        ));
    }

    #[test]
    fn levels_and_filtering() {
        let out = capture(fixed(), LevelFilter::INFO, || {
            tracing::trace!("t");
            tracing::debug!("d");
            tracing::info!("i");
            tracing::warn!("w");
            tracing::error!("e");
        });
        let levels: Vec<u64> = out
            .lines()
            .map(|l| {
                serde_json::from_str::<serde_json::Value>(l).unwrap()["level"].as_u64().unwrap()
            })
            .collect();
        assert_eq!(levels, [30, 40, 50]);
        let silent = capture(fixed(), parse_pino_level("silent").unwrap(), || tracing::error!("e"));
        assert!(silent.is_empty());
        assert_eq!(pino_level(&Level::TRACE), 10);
    }

    #[test]
    fn parses_pino_level_names() {
        assert_eq!(parse_pino_level("debug"), Some(LevelFilter::DEBUG));
        assert_eq!(parse_pino_level("fatal"), Some(LevelFilter::ERROR));
        assert_eq!(parse_pino_level("verbose"), None);
    }

    #[test]
    fn span_fields_recorded_later_are_bindings_too() {
        let out = capture(
            PinoConfig { pid: None, hostname: None, ..fixed() },
            LevelFilter::TRACE,
            || {
                let outer = tracing::info_span!("o", store = "coc-service");
                let _a = outer.enter();
                let inner = tracing::info_span!("i", taskId = tracing::field::Empty);
                inner.record("taskId", "t-1");
                let _b = inner.enter();
                tracing::info!(attempt = 2u64, "retry");
            },
        );
        assert_eq!(
            out,
            "{\"level\":30,\"time\":1700000000000,\"store\":\"coc-service\",\"taskId\":\"t-1\",\"attempt\":2,\"msg\":\"retry\"}\n"
        );
    }

    #[test]
    fn js_number_printing() {
        let s = |v: f64| {
            let mut o = String::new();
            push_js_number(&mut o, v);
            o
        };
        assert_eq!(s(1.0), "1");
        assert_eq!(s(-0.25), "-0.25");
        assert_eq!(s(f64::NAN), "null");
        assert_eq!(s(f64::INFINITY), "null");
        assert_eq!(s(1e21), "1e+21");
        assert_eq!(s(1.5e-7), "1.5e-7");
        assert_eq!(s(1.5e-5), "0.000015");
        assert_eq!(s(0.000001), "0.000001");
        assert_eq!(s(1e-7), "1e-7");
        assert_eq!(s(123456.789), "123456.789");
        assert_eq!(s(1e20), "100000000000000000000");
        assert_eq!(s(1.7976931348623157e308), "1.7976931348623157e+308");
        assert_eq!(s(-0.0), "0");
        assert_eq!(s(9007199254740993.0), "9007199254740992");
    }

    #[test]
    fn debug_and_display_values_become_strings() {
        let out = capture(
            PinoConfig { pid: None, hostname: None, ..fixed() },
            LevelFilter::TRACE,
            || {
                tracing::info!(list = ?vec![1, 2], shown = %"ctl\u{1}", "m");
            },
        );
        assert_eq!(
            out,
            "{\"level\":30,\"time\":1700000000000,\"list\":\"[1, 2]\",\"shown\":\"ctl\\u0001\",\"msg\":\"m\"}\n"
        );
    }

    #[test]
    fn categories_match_typescript() {
        assert_eq!(LogCategory::Ai.as_str(), "AI Service");
        assert_eq!(LogCategory::MapReduce.to_string(), "Map-Reduce");
        assert_eq!(LogCategory::Ado.as_str(), "ADO");
    }

    #[test]
    fn default_config_uses_process_identity() {
        let cfg = PinoConfig::default();
        assert_eq!(cfg.pid, Some(std::process::id()));
        assert_eq!(cfg.hostname.as_deref(), Some(hostname().as_str()));
        assert!(system_clock() > 1_600_000_000_000);
    }
}
