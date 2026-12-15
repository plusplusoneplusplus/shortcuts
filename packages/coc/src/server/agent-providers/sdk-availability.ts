/**
 * Every registered agent SDK's own availability check, turned-off providers
 * too: what the admin page shows before a provider is enabled.
 */

import type { SDKServiceRegistry } from '@plusplusoneplusplus/coc-agent-sdk';

export async function checkSdkAvailability(
    registry: Pick<SDKServiceRegistry, 'size' | 'getProviderNames' | 'get'> | undefined,
): Promise<Record<string, { available: boolean; error?: string }>> {
    const result: Record<string, { available: boolean; error?: string }> = {};
    if (!registry || registry.size === 0) {return result;}
    await Promise.all(registry.getProviderNames().map(async (name) => {
        try {
            const avail = await registry.get(name)!.isAvailable();
            result[name] = { available: avail.available, ...(avail.error ? { error: avail.error } : {}) };
        } catch (err) {
            result[name] = { available: false, error: err instanceof Error ? err.message : String(err) };
        }
    }));
    return result;
}
