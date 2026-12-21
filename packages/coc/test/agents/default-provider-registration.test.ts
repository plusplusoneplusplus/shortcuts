import { afterEach, describe, expect, it, vi } from 'vitest';

let loadedSdk: typeof import('../../src/agents/index') | undefined;

describe('default SDK provider registration', () => {
    afterEach(() => {
        loadedSdk?.resetCopilotSDKService();
        loadedSdk = undefined;
        vi.resetModules();
    });

    it('registers the Copilot provider when the public SDK entrypoint is imported', async () => {
        vi.resetModules();

        const sdk = loadedSdk = await import('../../src/agents/index');
        const provider = sdk.sdkServiceRegistry.get(sdk.SDK_PROVIDER_COPILOT);

        expect(provider).toBeDefined();
        expect(provider).toBe(sdk.CopilotSDKService.getInstance());
    });

    it('re-registers the existing Copilot singleton if its registry entry is removed', async () => {
        vi.resetModules();

        const sdk = loadedSdk = await import('../../src/agents/index');
        const provider = sdk.CopilotSDKService.getInstance();

        sdk.sdkServiceRegistry.unregister(sdk.SDK_PROVIDER_COPILOT);
        expect(sdk.sdkServiceRegistry.has(sdk.SDK_PROVIDER_COPILOT)).toBe(false);

        expect(sdk.CopilotSDKService.getInstance()).toBe(provider);
        expect(sdk.sdkServiceRegistry.get(sdk.SDK_PROVIDER_COPILOT)).toBe(provider);
    });
});
