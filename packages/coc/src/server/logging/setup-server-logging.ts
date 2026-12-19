/**
 * Shared server-logging setup.
 *
 * Wires the Pino logger stack into the coc-server capture chain so that
 * request logs, AI-service logs, and Claude-SDK logs all flow into:
 *   - the in-process ring buffer that feeds ServerService.WatchLogs
 *     (via the `setServerLogger()` capture proxy), and
 *   - the optional `<logDir>/*.ndjson` files.
 *
 * This block used to live inline in the CLI `serve` command. It is extracted
 * here so BOTH entry points can share identical wiring:
 *   - `packages/coc/src/commands/serve.ts` (the `coc serve` CLI), and
 *   - `packages/coc-desktop/src/server-entry.ts` (the desktop-forked server),
 *     which reaches this helper via `require('@plusplusoneplusplus/coc/server')`.
 *
 * Keeping it in one place guarantees the desktop-forked server captures logs
 * exactly like the CLI, and that `setServerLogger()` is invoked exactly once
 * per process (no double-wrapping of the capture proxy).
 */

import type pino from 'pino';
import { createCLIPinoLogger, pinoAdapterForPipelineCore } from '../../pino-setup';
import { resolveLoggingConfig } from '../../config';
import type { LoggingConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { setLogger } from '@plusplusoneplusplus/coc-core';
import { initAIServiceLogger } from '@plusplusoneplusplus/forge';
import { initSDKLogger } from '@plusplusoneplusplus/coc-agent-sdk';
import { setServerLogger, withLogCapture } from './server-logger';

export interface SetupServerLoggingOptions {
    /** Minimum log level (CLI `--log-level`), overrides config-file level. */
    logLevel?: string;
    /** Directory for `*.ndjson` log files (e.g. `<dataDir>/logs`). */
    logDir: string;
    /** Loaded config file — its `logging:` section is honored if present. */
    fileConfig?: { logging?: LoggingConfig };
}

/**
 * Create the Pino logger stack and route it through the coc-server capture
 * proxy. Call this ONCE per process, before `createExecutionServer()`.
 *
 * @returns the root `ai` and `coc` Pino child loggers (the caller may use
 *   `coc` for its own structured startup logs).
 */
export function setupServerLogging(
    opts: SetupServerLoggingOptions,
): { ai: pino.Logger; coc: pino.Logger } {
    const { ai, coc } = createCLIPinoLogger(
        resolveLoggingConfig(
            { logLevel: opts.logLevel, logDir: opts.logDir },
            opts.fileConfig?.logging,
        ),
    );
    // Server logs (http, websocket, queue, …) go to the coc-service store;
    // the capture proxy also feeds them to the WatchLogs ring buffer.
    setServerLogger(coc);
    // AI-domain logs go to the ai-service store, through the same capture
    // buffer. Derive them from `ai`, not from getServerLogger(): a child of the
    // coc-service logger would write to coc-service.ndjson with a second
    // "store" key.
    const aiCaptured = withLogCapture(ai);
    initAIServiceLogger(aiCaptured.child({ component: 'ai-service' }));
    // Route coc-agent-sdk getSDKLogger() through the same capture chain so
    // Claude SDK debug logs appear in the dashboard log stream.
    initSDKLogger(aiCaptured.child({ component: 'claude-sdk' }));
    // Route forge getLogger() through the same capture chain so MCP/AI debug
    // logs (LogCategory.MCP, LogCategory.AI) appear in the WatchLogs stream
    // dashboard view.
    setLogger(pinoAdapterForPipelineCore(aiCaptured));
    return { ai, coc };
}
