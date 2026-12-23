/**
 * Dedicated resolver functions that merge CLI options with config defaults
 * for each command. Eliminates inline type assertions and manual field mapping
 * from command handlers.
 */

import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import type { WipeDataCommandOptions } from './wipe-data';
import type { ServeCommandOptions } from '../server/types';
import { resolveDataDir } from '../data-dir';

export function resolveServeOptions(
    opts: Record<string, unknown>,
    config: ResolvedCLIConfig,
    savedDataDir?: string,
): ServeCommandOptions {
    return {
        port: (opts.port as number | undefined) ?? config.serve?.port,
        host: (opts.host as string | undefined) ?? config.serve?.host,
        dataDir: resolveDataDir(opts.dataDir as string | undefined, savedDataDir),
        open: opts.open as boolean | undefined,
        theme: ((opts.theme as string | undefined) ?? config.serve?.theme) as ServeCommandOptions['theme'],
        noColor: opts.color === false,
        drainTimeout: opts.drainTimeout as number | undefined,
        noDrain: opts.drain === false,
        queueRestartPolicy: (opts.queueRestartPolicy as ServeCommandOptions['queueRestartPolicy'] | undefined) ?? config.queue?.restartPolicy,
        queueHistoryLimit: (opts.queueHistoryLimit as number | undefined) ?? config.queue?.historyLimit,
        queueRestartDelay: (opts.queueRestartDelay as number | undefined) ?? config.queue?.restartPickupDelayMs,
        logLevel: opts.logLevel as string | undefined,
        logDir: opts.logDir as string | undefined,
        mcp: opts.mcp === true,
    };
}

export function resolveWipeDataOptions(
    opts: Record<string, unknown>,
    savedDataDir?: string,
): WipeDataCommandOptions {
    return {
        confirm: Boolean(opts.confirm),
        dryRun: Boolean(opts.dryRun),
        dataDir: resolveDataDir(opts.dataDir as string | undefined, savedDataDir),
        noColor: opts.color === false,
    };
}
