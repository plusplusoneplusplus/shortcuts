/**
 * Freehand (Microsoft Research's minimal agent harness) as an ACP provider.
 *
 * `freehand acp` serves ACP v1 on stdio. Model and reasoning effort are global
 * CLI flags, so they go before the subcommand: `freehand --model M --effort E acp`.
 * Models come from `freehand models`. Freehand sends no ACP usage, so token
 * usage is read from its session journal (see freehand-usage.ts). Rust does
 * both, in coc-native or, with `COC_TURN_OWNER_ACP=server`, in coc-server.
 */

import { AcpChannelError, listFreehandModels, listRemoteFreehandModels, type StoreOwner } from '@plusplusoneplusplus/coc-native';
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

function freehandCommand(): string {
    return process.env[FREEHAND_PATH_ENV] || 'freehand';
}

async function freehandModels(command: string, owner: StoreOwner): Promise<IModelInfo[]> {
    const launch = { command, args: ['models'] };
    try {
        return await (owner === 'server' ? listRemoteFreehandModels : listFreehandModels)(launch);
    } catch (err) {
        if (err instanceof AcpChannelError) {throw err;}
        getSDKLogger().warn({ provider: FREEHAND_PROVIDER, error: err instanceof Error ? err.message : String(err) },
            'freehand models failed; returning no models');
        return [];
    }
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
        listModels: owner => freehandModels(command, owner),
        trackUsage: (sessionId, { model }, owner) => createFreehandUsageReader(sessionId, { model, owner }),
        installHint: FREEHAND_INSTALL_HINT,
    };
}

/** Register the Freehand provider under `freehand` in `sdkServiceRegistry`. */
export function registerFreehandSDKService(): AcpSDKService {
    return registerAcpSDKService(createFreehandSpec());
}
