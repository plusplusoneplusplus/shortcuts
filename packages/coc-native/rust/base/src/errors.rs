//! Error codes and the CoC error type, ported from `coc-core/src/errors`.
//!
//! [`ErrorCode`] and [`WorkflowErrorCode`] carry the exact wire strings the
//! TypeScript `ErrorCode` / `WorkflowErrorCode` consts use, so a code that
//! crosses a process or N-API boundary reads the same on both sides.
//! [`CocError`] is the Rust counterpart of `PipelineCoreError`.

use std::error::Error as StdError;
use std::fmt;
use std::io;
use std::str::FromStr;

use serde_json::Value;

macro_rules! string_enum {
    ($(#[$meta:meta])* $name:ident { $($(#[$vmeta:meta])* $variant:ident = $wire:literal,)* }) => {
        $(#[$meta])*
        #[cfg_attr(feature = "napi", napi_derive::napi(string_enum = "UPPER_SNAKE"))]
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum $name {
            $($(#[$vmeta])* $variant,)*
        }

        impl $name {
            /// Every code, in declaration order (the TypeScript object's key order).
            pub const ALL: &'static [$name] = &[$($name::$variant,)*];

            /// The wire string, identical to the TypeScript constant's value.
            pub const fn as_str(self) -> &'static str {
                match self { $($name::$variant => $wire,)* }
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(self.as_str())
            }
        }

        impl FromStr for $name {
            type Err = UnknownCode;
            fn from_str(s: &str) -> Result<Self, UnknownCode> {
                match s {
                    $($wire => Ok($name::$variant),)*
                    _ => Err(UnknownCode(s.to_owned())),
                }
            }
        }
    };
}

/// A string that is not one of the known codes.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("unknown error code: {0}")]
pub struct UnknownCode(pub String);

string_enum! {
    /// Well-known CoC error codes; the TypeScript constants are generated from this enum.
    ErrorCode {
        /// Operation was cancelled by user or system.
        Cancelled = "CANCELLED",
        /// Operation exceeded its timeout limit.
        Timeout = "TIMEOUT",
        /// All retry attempts have been exhausted.
        RetryExhausted = "RETRY_EXHAUSTED",
        /// AI invocation failed (SDK, CLI, or other backend).
        AiInvocationFailed = "AI_INVOCATION_FAILED",
        /// AI response could not be parsed.
        AiResponseParseFailed = "AI_RESPONSE_PARSE_FAILED",
        /// AI session pool exhausted.
        AiPoolExhausted = "AI_POOL_EXHAUSTED",
        /// Generic pipeline execution failure.
        PipelineExecutionFailed = "PIPELINE_EXECUTION_FAILED",
        /// Pipeline filter phase failed.
        PipelineFilterFailed = "PIPELINE_FILTER_FAILED",
        /// Pipeline input validation failed.
        PipelineInputInvalid = "PIPELINE_INPUT_INVALID",
        /// Pipeline configuration is invalid.
        PipelineConfigInvalid = "PIPELINE_CONFIG_INVALID",
        /// Split phase failed.
        MapReduceSplitFailed = "MAP_REDUCE_SPLIT_FAILED",
        /// Map phase failed for one or more items.
        MapReduceMapFailed = "MAP_REDUCE_MAP_FAILED",
        /// Reduce phase failed.
        MapReduceReduceFailed = "MAP_REDUCE_REDUCE_FAILED",
        /// Task exceeded its timeout.
        QueueTaskTimeout = "QUEUE_TASK_TIMEOUT",
        /// Task execution failed.
        QueueTaskFailed = "QUEUE_TASK_FAILED",
        /// Queue is not running.
        QueueNotRunning = "QUEUE_NOT_RUNNING",
        /// CSV parsing failed.
        CsvParseError = "CSV_PARSE_ERROR",
        /// Template rendering failed.
        TemplateError = "TEMPLATE_ERROR",
        /// Required template variable is missing.
        MissingVariable = "MISSING_VARIABLE",
        /// Prompt file resolution failed.
        PromptResolutionFailed = "PROMPT_RESOLUTION_FAILED",
        /// Skill resolution failed.
        SkillResolutionFailed = "SKILL_RESOLUTION_FAILED",
        /// Input generation failed.
        InputGenerationFailed = "INPUT_GENERATION_FAILED",
        /// File not found (wrapper for ENOENT).
        FileNotFound = "FILE_NOT_FOUND",
        /// Permission denied (wrapper for EACCES).
        PermissionDenied = "PERMISSION_DENIED",
        /// Generic file system error.
        FileSystemError = "FILE_SYSTEM_ERROR",
        /// Error code could not be determined.
        Unknown = "UNKNOWN",
    }
}

string_enum! {
    /// DAG workflow error codes; the TypeScript constants are generated from this enum.
    WorkflowErrorCode {
        /// Workflow has no nodes defined.
        WorkflowEmpty = "WORKFLOW_EMPTY",
        /// A `from` reference points to a non-existent node ID.
        UnknownNodeRef = "UNKNOWN_NODE_REF",
        /// The DAG contains a cycle.
        CycleDetected = "CYCLE_DETECTED",
        /// An AI-capable node is missing a required prompt or promptFile.
        MissingPrompt = "MISSING_PROMPT",
        /// A filter node is missing a required rule.
        MissingRule = "MISSING_RULE",
        /// A reduce node is missing a required strategy.
        MissingStrategy = "MISSING_STRATEGY",
        /// A script node is missing a required `run` command.
        MissingCommand = "MISSING_COMMAND",
        /// A merge node has fewer than two entries in `from`.
        MergeNeedsMultipleParents = "MERGE_NEEDS_MULTIPLE_PARENTS",
        /// A script node produced output that could not be parsed.
        ScriptInvalidOutput = "SCRIPT_INVALID_OUTPUT",
        /// A script node exited with a non-zero exit code.
        ScriptNonzeroExit = "SCRIPT_NONZERO_EXIT",
    }
}

/// `mapSystemErrorCode`: map a Node `errno` code string (`ENOENT`, ...) to an
/// [`ErrorCode`]. Same table and the same `E*` fallback as the TypeScript.
pub fn map_system_error_code(node_code: &str) -> ErrorCode {
    match node_code {
        "ENOENT" => ErrorCode::FileNotFound,
        "EACCES" | "EPERM" => ErrorCode::PermissionDenied,
        "ETIMEDOUT" | "ESOCKETTIMEDOUT" => ErrorCode::Timeout,
        "ECONNREFUSED" | "ENOTFOUND" | "EAI_AGAIN" => ErrorCode::AiInvocationFailed,
        c if c.starts_with('E') => ErrorCode::FileSystemError,
        _ => ErrorCode::Unknown,
    }
}

/// The Rust-side equivalent of `mapSystemErrorCode` for `std::io::Error`,
/// following the same buckets Node's errno codes land in.
pub fn map_io_error_kind(kind: io::ErrorKind) -> ErrorCode {
    use io::ErrorKind as K;
    match kind {
        K::NotFound => ErrorCode::FileNotFound,
        K::PermissionDenied => ErrorCode::PermissionDenied,
        K::TimedOut => ErrorCode::Timeout,
        K::ConnectionRefused => ErrorCode::AiInvocationFailed,
        _ => ErrorCode::FileSystemError,
    }
}

type BoxError = Box<dyn StdError + Send + Sync + 'static>;

/// Rust counterpart of `PipelineCoreError`: a message, a well-known
/// [`ErrorCode`], optional metadata, and an optional source (the TS `cause`).
///
/// Metadata keeps insertion order so [`CocError::to_detailed_string`] and
/// [`CocError::meta_json`] match `JSON.stringify(meta)` key for key.
#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct CocError {
    message: String,
    code: ErrorCode,
    meta: Vec<(String, Value)>,
    #[source]
    source: Option<BoxError>,
}

impl CocError {
    /// `new PipelineCoreError(message)`: code defaults to [`ErrorCode::Unknown`].
    pub fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), code: ErrorCode::Unknown, meta: Vec::new(), source: None }
    }

    /// An error with the given code.
    pub fn with_code(code: ErrorCode, message: impl Into<String>) -> Self {
        Self::new(message).code(code)
    }

    /// `new CancellationError(message)`: code [`ErrorCode::Cancelled`].
    pub fn cancelled(message: impl Into<String>) -> Self {
        Self::with_code(ErrorCode::Cancelled, message)
    }

    /// Set the code.
    pub fn code(mut self, code: ErrorCode) -> Self {
        self.code = code;
        self
    }

    /// Add one metadata entry; a repeated key replaces the earlier value in
    /// place, as `{ ...meta, [key]: value }` does in JavaScript.
    pub fn meta(mut self, key: impl Into<String>, value: impl Into<Value>) -> Self {
        let key = key.into();
        let value = value.into();
        match self.meta.iter_mut().find(|(k, _)| *k == key) {
            Some(slot) => slot.1 = value,
            None => self.meta.push((key, value)),
        }
        self
    }

    /// Attach the underlying cause.
    pub fn source(mut self, source: impl Into<BoxError>) -> Self {
        self.source = Some(source.into());
        self
    }

    /// The error message (without code or cause).
    pub fn message(&self) -> &str {
        &self.message
    }

    /// The well-known code.
    pub fn error_code(&self) -> ErrorCode {
        self.code
    }

    /// Metadata entries in insertion order.
    pub fn meta_entries(&self) -> &[(String, Value)] {
        &self.meta
    }

    /// True when the code is [`ErrorCode::Cancelled`] (`isCancellationError`).
    pub fn is_cancellation(&self) -> bool {
        self.code == ErrorCode::Cancelled
    }

    /// Metadata rendered as `JSON.stringify(meta)` would, or `None` when empty.
    pub fn meta_json(&self) -> Option<String> {
        if self.meta.is_empty() {
            return None;
        }
        let mut out = String::from("{");
        for (i, (k, v)) in self.meta.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str(&Value::String(k.clone()).to_string());
            out.push(':');
            out.push_str(&v.to_string());
        }
        out.push('}');
        Some(out)
    }

    /// `toDetailedString()`: `[CODE] message`, then `Meta: {...}` when there
    /// is metadata, then `Caused by: <source message>`, joined by newlines.
    pub fn to_detailed_string(&self) -> String {
        let mut parts = vec![format!("[{}] {}", self.code, self.message)];
        if let Some(meta) = self.meta_json() {
            parts.push(format!("Meta: {meta}"));
        }
        if let Some(source) = &self.source {
            parts.push(format!("Caused by: {source}"));
        }
        parts.join("\n")
    }

    /// `wrapError(message, cause, code?)`: wrap `cause`, keeping its code and
    /// metadata when it is itself a [`CocError`] and no code is given.
    pub fn wrap(
        message: impl Into<String>,
        cause: impl Into<BoxError>,
        code: Option<ErrorCode>,
    ) -> Self {
        let cause: BoxError = cause.into();
        let (inner_code, inner_meta) = match cause.downcast_ref::<CocError>() {
            Some(inner) => (Some(inner.code), inner.meta.clone()),
            None => (None, Vec::new()),
        };
        Self {
            message: message.into(),
            code: code.or(inner_code).unwrap_or(ErrorCode::Unknown),
            meta: inner_meta,
            source: Some(cause),
        }
    }
}

impl From<io::Error> for CocError {
    /// `toPipelineCoreError` for a Node system error: the code comes from the
    /// error kind and the original error becomes the source.
    fn from(err: io::Error) -> Self {
        let code = map_io_error_kind(err.kind());
        Self { message: err.to_string(), code, meta: Vec::new(), source: Some(Box::new(err)) }
    }
}

/// `getErrorCauseMessage(error, maxDepth)`: the messages along the source
/// chain, at most `max_depth` of them, joined by `" -> "`.
pub fn error_cause_message(error: &(dyn StdError + 'static), max_depth: usize) -> String {
    let mut messages = Vec::new();
    let mut current = Some(error);
    while let Some(err) = current {
        if messages.len() >= max_depth {
            break;
        }
        messages.push(err.to_string());
        current = err.source();
    }
    messages.join(" -> ")
}

/// Whether any error in the chain is a [`CocError`] with code `CANCELLED`.
pub fn is_cancellation_error(error: &(dyn StdError + 'static)) -> bool {
    error.downcast_ref::<CocError>().is_some_and(CocError::is_cancellation)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn codes_round_trip_through_wire_strings() {
        assert_eq!(ErrorCode::ALL.len(), 26);
        for code in ErrorCode::ALL {
            assert_eq!(code.as_str().parse::<ErrorCode>().unwrap(), *code);
        }
        assert_eq!(WorkflowErrorCode::ALL.len(), 10);
        for code in WorkflowErrorCode::ALL {
            assert_eq!(code.to_string().parse::<WorkflowErrorCode>().unwrap(), *code);
        }
        assert_eq!(ErrorCode::AiInvocationFailed.as_str(), "AI_INVOCATION_FAILED");
        assert_eq!(WorkflowErrorCode::ScriptNonzeroExit.as_str(), "SCRIPT_NONZERO_EXIT");
        assert!("NOPE".parse::<ErrorCode>().is_err());
    }

    #[test]
    fn maps_system_codes_like_typescript() {
        assert_eq!(map_system_error_code("ENOENT"), ErrorCode::FileNotFound);
        assert_eq!(map_system_error_code("EPERM"), ErrorCode::PermissionDenied);
        assert_eq!(map_system_error_code("EACCES"), ErrorCode::PermissionDenied);
        assert_eq!(map_system_error_code("ESOCKETTIMEDOUT"), ErrorCode::Timeout);
        assert_eq!(map_system_error_code("EAI_AGAIN"), ErrorCode::AiInvocationFailed);
        assert_eq!(map_system_error_code("EISDIR"), ErrorCode::FileSystemError);
        assert_eq!(map_system_error_code("whatever"), ErrorCode::Unknown);
        assert_eq!(map_system_error_code(""), ErrorCode::Unknown);
    }

    #[test]
    fn io_errors_get_codes_and_keep_the_source() {
        let err = CocError::from(io::Error::new(io::ErrorKind::NotFound, "no such file"));
        assert_eq!(err.error_code(), ErrorCode::FileNotFound);
        assert_eq!(err.message(), "no such file");
        assert!(StdError::source(&err).is_some());
        let denied = CocError::from(io::Error::from(io::ErrorKind::PermissionDenied));
        assert_eq!(denied.error_code(), ErrorCode::PermissionDenied);
        let other = CocError::from(io::Error::other("x"));
        assert_eq!(other.error_code(), ErrorCode::FileSystemError);
    }

    #[test]
    fn detailed_string_matches_typescript() {
        // new PipelineCoreError('Failed to parse CSV', { code: CSV_PARSE_ERROR,
        //   cause: new Error('bad quote'), meta: { filePath: 'input.csv', line: 42 } })
        //   .toDetailedString()
        let err = CocError::with_code(ErrorCode::CsvParseError, "Failed to parse CSV")
            .meta("filePath", "input.csv")
            .meta("line", 42)
            .source(io::Error::other("bad quote"));
        assert_eq!(
            err.to_detailed_string(),
            "[CSV_PARSE_ERROR] Failed to parse CSV\nMeta: {\"filePath\":\"input.csv\",\"line\":42}\nCaused by: bad quote"
        );
        assert_eq!(CocError::new("plain").to_detailed_string(), "[UNKNOWN] plain");
        assert_eq!(err.to_string(), "Failed to parse CSV");
    }

    #[test]
    fn meta_keeps_insertion_order_and_overwrites_in_place() {
        let err = CocError::new("m").meta("b", 1).meta("a", json!({"x": [1, 2]})).meta("b", 3);
        assert_eq!(err.meta_json().unwrap(), r#"{"b":3,"a":{"x":[1,2]}}"#);
    }

    #[test]
    fn wrap_inherits_code_and_meta_unless_overridden() {
        let inner = CocError::with_code(ErrorCode::Timeout, "slow").meta("timeoutMs", 500);
        let outer = CocError::wrap("map failed", inner, None);
        assert_eq!(outer.error_code(), ErrorCode::Timeout);
        assert_eq!(outer.meta_json().unwrap(), r#"{"timeoutMs":500}"#);
        assert_eq!(error_cause_message(&outer, 5), "map failed -> slow");

        let overridden =
            CocError::wrap("x", io::Error::other("y"), Some(ErrorCode::QueueTaskFailed));
        assert_eq!(overridden.error_code(), ErrorCode::QueueTaskFailed);
        assert_eq!(CocError::wrap("x", "plain cause", None).error_code(), ErrorCode::Unknown);
    }

    #[test]
    fn cause_chain_respects_max_depth() {
        let e = CocError::wrap("a", CocError::wrap("b", CocError::new("c"), None), None);
        assert_eq!(error_cause_message(&e, 5), "a -> b -> c");
        assert_eq!(error_cause_message(&e, 2), "a -> b");
    }

    #[test]
    fn cancellation_errors_are_recognised() {
        let e = CocError::cancelled("Operation cancelled");
        assert!(e.is_cancellation());
        assert!(is_cancellation_error(&e));
        assert!(!is_cancellation_error(&CocError::new("x")));
        assert!(!is_cancellation_error(&io::Error::other("x")));
    }
}
