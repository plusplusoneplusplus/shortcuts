/**
 * Freehand (Microsoft Research's minimal agent harness) as an ACP provider.
 *
 * `freehand acp` serves ACP v1 on stdio. Model and reasoning effort are global
 * CLI flags, so they go before the subcommand: `freehand --model M --effort E acp`.
 * Models come from `freehand models` (one `slug` or `slug  (name)` per line).
 * Freehand sends no ACP usage, so token usage is read from its session journal
 * (see freehand-usage.ts).
 */

import { execFile } from 'child_process';
import type { IModelInfo } from '../sdk-service-interface';
import { FREEHAND_PROVIDER } from '../sdk-service-registry';
import { getSDKLogger } from '../logger';
import { AcpSDKService, registerAcpSDKService, type AcpAgentSpec } from './acp-sdk-service';
import { createFreehandUsageReader } from './freehand-usage';

/** Env var overriding the `freehand` executable path. */
export const FREEHAND_PATH_ENV = 'COC_FREEHAND_PATH';

export const FREEHAND_INSTALL_HINT =
    'Install Freehand (macOS, Linux or WSL) with `uv tool install freehand-ai` or `pip install freehand-ai`, ' +
    'run `freehand login`, then restart CoC.';

const MODELS_TIMEOUT_MS = 20_000;

/** Parse `freehand models` output: `slug` or `slug  (Display name)` per line. */
export function parseFreehandModels(stdout: string): IModelInfo[] {
    const models: IModelInfo[] = [];
    for (const raw of stdout.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        const match = /^(\S+)(?:\s+\((.+)\))?$/.exec(line);
        if (!match) continue;
        models.push({ id: match[1], name: match[2] ?? match[1] });
    }
    return models;
}

function freehandCommand(): string {
    return process.env[FREEHAND_PATH_ENV] || 'freehand';
}

function listFreehandModels(command: string): Promise<IModelInfo[]> {
    return new Promise(resolve => {
        execFile(command, ['models'], { timeout: MODELS_TIMEOUT_MS, windowsHide: true }, (err, stdout) => {
            if (err) {
                getSDKLogger().warn({ provider: FREEHAND_PROVIDER, error: err.message }, 'freehand models failed; returning no models');
                resolve([]);
                return;
            }
            resolve(parseFreehandModels(stdout));
        });
    });
}

/** The ACP agent spec for Freehand. */
export function createFreehandSpec(command: string = freehandCommand()): AcpAgentSpec {
    return {
        provider: FREEHAND_PROVIDER,
        displayName: 'Freehand',
        command,
        args: ({ model, reasoningEffort }) => [
            ...(model ? ['--model', model] : []),
            ...(reasoningEffort ? ['--effort', reasoningEffort] : []),
            'acp',
        ],
        listModels: () => listFreehandModels(command),
        trackUsage: (sessionId, { model }) => createFreehandUsageReader(sessionId, { model }),
        installHint: FREEHAND_INSTALL_HINT,
    };
}

/** Register the Freehand provider under `freehand` in `sdkServiceRegistry`. */
export function registerFreehandSDKService(): AcpSDKService {
    return registerAcpSDKService(createFreehandSpec());
}
