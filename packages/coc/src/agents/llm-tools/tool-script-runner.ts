/**
 * ToolScriptRunner — runs a model-written `run_tool_script` script that calls
 * CoC tools as async functions, and returns only what the script returns.
 *
 * coc-server runs the script and holds its limits: the call budget, the calls
 * in flight and the nesting depth ({@link runToolScriptInFront}). This process
 * runs each `tools.X(args)` call through `CocToolRuntime.callTool`, the same
 * (already filtered and approval-gated) handlers the model could call directly.
 *
 * Provider-neutral: depends only on `CocToolRuntime` and `ToolEvent`. Inner
 * calls are reported through `onToolEvent` with `parentToolCallId` set to the
 * script's own call id, so the timeline nests them under the script.
 *
 * There is no timeout and no output cap by design. A run ends when the script
 * returns or throws, or when `signal` aborts (turn end / cancel).
 */

import type { ToolEvent } from '../types';
import type { CocToolRuntime } from './coc-tool-runtime';
import { runToolScriptInFront, type ToolScriptFrontChannel } from './front-tool-script';

/** Name of the tool scripts may call to start a nested script. */
export const RUN_TOOL_SCRIPT_TOOL_NAME = 'run_tool_script';
/** What coc-server holds a script to (`rust/server/src/tool_scripts.rs`), named in the tool's text. The top-level script is depth 1. */
export const MAX_SCRIPT_DEPTH = 3;
export const MAX_CALLS_PER_SCRIPT = 50;
export const MAX_IN_FLIGHT_PER_SCRIPT = 4;

export interface ToolScriptRunOptions {
    code: string;
    /** Runtime over the scriptable tools only. */
    runtime: CocToolRuntime;
    /** `toolCallId` of the script call; parent id for inner call events. */
    scriptToolCallId: string;
    /** 1 for a top-level script. */
    depth: number;
    signal?: AbortSignal;
    /** Optional JSON state, exposed only when supplied (background conditions). */
    state?: unknown;
    /** Reject lossy JSON conversion before the value leaves the worker. Default false. */
    requireJsonResult?: boolean;
    /** Defaults to true for chat. Background callers must check the owner's tool policy. */
    allowNestedScripts?: boolean;
    onToolEvent?: (event: ToolEvent) => void;
    /** The coc-server that runs the script (tests); by default the one this server runs behind. */
    front?: ToolScriptFrontChannel;
}

export interface ToolScriptError {
    name: string;
    message: string;
    code?: string;
}

export interface ToolScriptCallRecord {
    name: string;
    ok: boolean;
    error?: string;
    /** Number of image blocks the tool returned (not passed into the script). */
    images?: number;
}

export interface ToolScriptRunResult {
    ok: boolean;
    result?: unknown;
    error?: ToolScriptError;
    logs: Array<{ level: 'log' | 'info' | 'warn' | 'error'; text: string }>;
    calls: ToolScriptCallRecord[];
    callCount: number;
}

/** Run one script to completion. Never throws. */
export function runToolScript(opts: ToolScriptRunOptions): Promise<ToolScriptRunResult> {
    if (opts.signal?.aborted) {
        const error: ToolScriptError = { name: 'ToolCallError', message: 'The script was aborted', code: 'ABORTED' };
        return Promise.resolve({ ok: false, error, logs: [], calls: [], callCount: 0 });
    }
    return runToolScriptInFront(opts, opts.front);
}

/**
 * The JSON shape returned to the model (and to a parent script for a nested
 * run): `{ result, logs, calls, callCount }` on success, `{ error, ... }` on failure.
 */
export function toModelPayload(run: ToolScriptRunResult): Record<string, unknown> {
    const head = run.ok ? { result: run.result ?? null } : { error: run.error };
    return { ...head, logs: run.logs, calls: run.calls, callCount: run.callCount };
}
