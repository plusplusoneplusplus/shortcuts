/**
 * CLI-specific Pino logger initialization.
 *
 * Creates a root Pino logger wired for CLI usage:
 * - pino-pretty to stderr in TTY mode
 * - Optional .ndjson file destinations under logDir, one file per store
 * - Exports loggers for the ai-service and coc-service stores
 * - Exports a coc-core Logger adapter via createPinoAdapter
 */

import path from 'path';
import fs from 'fs';
import pino from 'pino';
import { createPinoAdapter } from '@plusplusoneplusplus/forge';
import type { Logger } from '@plusplusoneplusplus/coc-core';
import { isColorEnabled } from './logger';
import type { ResolvedLoggingConfig } from '@plusplusoneplusplus/coc-shared/coc';

// ============================================================================
// Types
// ============================================================================

export interface CLIPinoLoggers {
    /** Root of the coc-service store (writes to stderr and coc-service.ndjson). */
    root: pino.Logger;
    /** Child logger tagged with store: 'ai-service'. */
    ai: pino.Logger;
    /** Child logger tagged with store: 'coc-service'. */
    coc: pino.Logger;
}

// ============================================================================
// Factory
// ============================================================================

/**
 * Open an async `.ndjson` file destination with an error handler attached.
 *
 * `pino.destination({ sync: false })` returns a SonicBoom stream that opens and
 * flushes the file asynchronously. If the write fails (directory removed out
 * from under us, disk full, permissions), SonicBoom emits an `error` event —
 * and with no listener Node re-throws it as an uncaught exception that would
 * crash the server. Log files are best-effort, so swallow the error rather than
 * take the process down; stderr (and the in-process ring buffer) keep working.
 */
function fileDestination(dest: string): pino.DestinationStream {
    const stream = pino.destination({ dest, sync: false });
    stream.on('error', () => { /* best-effort file logging — never crash the process */ });
    return stream;
}

/**
 * Open a pino transport with an error handler attached.
 *
 * `pino.transport()` loads its targets (pino-pretty, pino/file) inside a worker
 * thread. If a target fails to boot — a broken or half-installed transport
 * dependency, a worker that cannot be spawned — the returned ThreadStream emits
 * an `error` event, and with no listener Node re-throws it as an uncaught
 * exception that would crash the server at logger-construction time, before a
 * caller can report why. Logging is best-effort, so swallow the error rather
 * than take the process down; the caller keeps running with degraded logs.
 */
function guardedTransport(options: pino.TransportSingleOptions | pino.TransportMultiOptions): pino.DestinationStream {
    const stream = pino.transport(options);
    stream.on('error', () => { /* best-effort transport logging — never crash the process */ });
    return stream;
}

/**
 * Create the CLI Pino loggers: one per store, each writing to stderr and to
 * its own `<dir>/<store>.ndjson` file.
 *
 * The two stores are separate Pino instances, not children of one root with
 * every file attached: a shared root would copy every record into both files.
 * Both instances share the stderr destination (a single pino-pretty worker in
 * pretty mode).
 *
 * Level is taken from resolved.level. Pretty mode resolves 'auto' via TTY detection.
 * File logging is opt-in via resolved.dir. Per-store level overrides are applied
 * to the store loggers via resolved.stores.
 */
export function createCLIPinoLogger(resolved: ResolvedLoggingConfig): CLIPinoLoggers {
    const level = resolved.level ?? 'info';
    const usePretty = resolved.pretty === 'auto'
        ? process.stderr.isTTY === true
        : (resolved.pretty as boolean);
    const colorize = isColorEnabled() && (process.stderr.isTTY === true);

    const pinoOpts: pino.LoggerOptions = {
        level,
        serializers: { err: pino.stdSerializers.err },
    };

    const prettyTransportOptions = {
        colorize,
        translateTime: 'SYS:standard',
        ignore: 'pid,hostname,store',
        messageFormat: '{category} {msg}',
        levelFirst: true,
    };

    if (resolved.dir) {
        // Ensure log directory exists before opening file streams
        fs.mkdirSync(resolved.dir, { recursive: true });
    }

    // Each store gets its own file unless stores[store].file is false.
    const storeFile = (store: 'ai-service' | 'coc-service'): string | undefined =>
        resolved.dir && resolved.stores?.[store]?.file !== false
            ? path.join(resolved.dir, `${store}.ndjson`)
            : undefined;

    const aiFile = storeFile('ai-service');
    const cocFile = storeFile('coc-service');

    // Pretty-only mode keeps pino-pretty's default destination, as before.
    const stderr: pino.DestinationStream = usePretty
        ? guardedTransport({
            target: 'pino-pretty',
            options: aiFile || cocFile ? { ...prettyTransportOptions, destination: 2 } : prettyTransportOptions,
        })
        : process.stderr;

    // Levels are gated by each logger; the streams pass everything through.
    const storeRoot = (file: string | undefined): pino.Logger => file
        ? pino(pinoOpts, pino.multistream([
            { level: 'trace', stream: stderr },
            { level: 'trace', stream: fileDestination(file) },
        ]))
        : pino(pinoOpts, stderr);

    const aiRoot = storeRoot(aiFile);
    const root = storeRoot(cocFile);

    // Store loggers, with per-store level overrides
    const ai = aiRoot.child({ store: 'ai-service' });
    const aiStoreLevel = resolved.stores?.['ai-service']?.level;
    if (aiStoreLevel) { ai.level = aiStoreLevel; }

    const coc = root.child({ store: 'coc-service' });
    const cocStoreLevel = resolved.stores?.['coc-service']?.level;
    if (cocStoreLevel) { coc.level = cocStoreLevel; }

    return { root, ai, coc };
}

// ============================================================================
// Adapter
// ============================================================================

/**
 * Wrap a Pino logger in the coc-core Logger interface.
 */
export function pinoAdapterForPipelineCore(pinoLogger: pino.Logger): Logger {
    return createPinoAdapter(pinoLogger);
}
