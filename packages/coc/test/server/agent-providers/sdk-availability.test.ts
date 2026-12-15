import { describe, expect, it } from 'vitest';
import type { IAvailabilityResult } from '@plusplusoneplusplus/coc-agent-sdk';
import { SDKServiceRegistry } from '@plusplusoneplusplus/coc-agent-sdk';
import { checkSdkAvailability } from '../../../src/server/agent-providers/sdk-availability';
import { createMockSDKService } from '../../helpers/mock-sdk-service';

function registryWith(services: Record<string, IAvailabilityResult | Error>): SDKServiceRegistry {
    const registry = new SDKServiceRegistry();
    for (const [name, avail] of Object.entries(services)) {
        const { service } = createMockSDKService({ available: avail instanceof Error ? { available: true } : avail });
        if (avail instanceof Error) {service.isAvailable = async () => { throw avail; };}
        registry.register(name, service);
    }
    return registry;
}

describe('checkSdkAvailability', () => {
    it('answers nothing without a registry', async () => {
        await expect(checkSdkAvailability(undefined)).resolves.toEqual({});
        await expect(checkSdkAvailability(new SDKServiceRegistry())).resolves.toEqual({});
    });

    it('answers each registered SDK, with the error of an unavailable one', async () => {
        const result = await checkSdkAvailability(registryWith({
            copilot: { available: true },
            codex: { available: false, error: 'Codex SDK not installed. Run npm install.' },
        }));
        expect(result).toEqual({
            copilot: { available: true },
            codex: { available: false, error: 'Codex SDK not installed. Run npm install.' },
        });
    });

    it('reports a check that throws as unavailable', async () => {
        const result = await checkSdkAvailability(registryWith({ claude: new Error('boom') }));
        expect(result).toEqual({ claude: { available: false, error: 'boom' } });
    });
});
