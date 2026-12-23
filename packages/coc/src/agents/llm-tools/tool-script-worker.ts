/**
 * The messages of the program a `run_tool_script` script runs inside,
 * coc-native's `rust/core/src/tool_script/worker.js`. It comes from the addon
 * as a source string (`toolScriptWorkerSource`), started with
 * `new Worker(source, { eval: true })`.
 *
 * The worker exists so a run can be killed (`worker.terminate()`), not to make
 * it safe. The script runs in a fresh `node:vm` context to avoid accidental
 * host-state coupling; that is not a security boundary and matches CoC's
 * local trust model (the same trust as AI-written shell commands).
 *
 * The context gets `tools`, `console` and `ToolCallError` plus the standard
 * built-ins. There is no `require`, `process`, `fetch` or timers. Every
 * `tools.<name>(args)` call is proxied to the parent over the message port;
 * the parent enforces the call budget, concurrency and nesting depth.
 *
 * Pure Node.js; uses only built-in modules.
 */

/** `workerData` handed to the worker at start. */
export interface ToolScriptWorkerData {
    code: string;
    toolNames: string[];
    stateJson?: string;
    requireJsonResult?: boolean;
}

export type ToolScriptErrorCode =
    | 'TOOL_ERROR'
    | 'UNKNOWN_TOOL'
    | 'CALL_LIMIT'
    | 'DEPTH_LIMIT'
    | 'ABORTED'
    | 'UNSERIALIZABLE_RESULT';

export interface ToolScriptError {
    name: string;
    message: string;
    code?: string;
}

export type ToolScriptLogLevel = 'log' | 'info' | 'warn' | 'error';

/** Worker → parent messages. */
export type ToolScriptWorkerMessage =
    | { type: 'call'; id: number; name: string; args: unknown }
    | { type: 'log'; level: ToolScriptLogLevel; text: string }
    | { type: 'done'; ok: true; value?: string }
    | { type: 'done'; ok: false; error: ToolScriptError };

/** Parent → worker: the answer to one `call`. */
export type ToolScriptResultMessage =
    | { type: 'result'; id: number; ok: true; text: string }
    | { type: 'result'; id: number; ok: false; error: { message: string; code: ToolScriptErrorCode } };
