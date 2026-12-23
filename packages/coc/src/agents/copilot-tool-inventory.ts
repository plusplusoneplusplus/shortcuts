import type { CopilotCliSession as CopilotSession } from './copilot-cli/client';
import { copilotToolInventory, unavailableToolInventory, type RuntimeToolInventory } from '@plusplusoneplusplus/coc-native';

/**
 * How long to wait for the session's tool catalog. `initializeAndValidate` resolves only
 * once every MCP server has connected or been given up on, and the Copilot runtime itself
 * waits up to 60 s for that before the first model call. Waiting slightly longer than
 * the runtime adds no latency to the turn, while a shorter cap reported the whole catalog
 * as unavailable whenever an MCP server was slow to start (typically the first turns).
 */
export const COPILOT_TOOL_INVENTORY_TIMEOUT_MS = 65_000;

/** Read the active session catalog, never the client-wide built-in catalog or MCP configuration. */
export async function captureCopilotToolInventory(
    session: CopilotSession,
    signal?: AbortSignal,
    timeoutMs = COPILOT_TOOL_INVENTORY_TIMEOUT_MS,
): Promise<RuntimeToolInventory> {
    const rpc = session.rpc?.tools;
    if (!rpc?.initializeAndValidate || !rpc?.getCurrentMetadata || signal?.aborted) return unavailableToolInventory('copilot');
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let stopped = false;
    try {
        const cancelled = new Promise<never>((_, reject) => {
            timer = setTimeout(() => { stopped = true; reject(new Error('Inventory discovery timeout')); }, timeoutMs);
            onAbort = () => { stopped = true; reject(new Error('Inventory discovery aborted')); };
            signal?.addEventListener('abort', onAbort, { once: true });
        });
        const metadata = await Promise.race([
            (async () => {
                await rpc.initializeAndValidate();
                if (stopped || signal?.aborted) throw new Error('Inventory discovery aborted');
                return rpc.getCurrentMetadata() as Promise<{ tools?: unknown }>;
            })(),
            cancelled,
        ]);
        return signal?.aborted ? unavailableToolInventory('copilot') : copilotToolInventory(metadata?.tools);
    } catch {
        // Provider errors may contain credentials or commands. Use fixed copy.
        return unavailableToolInventory('copilot');
    } finally {
        if (timer) clearTimeout(timer);
        if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
}
