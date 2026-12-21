/**
 * CopilotSDKService warm-client status: the snapshot read (`getWarmStatus`), the
 * pushed transitions (`onWarmStatusChange`), `evictWarm`, and TTL <= 0.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CopilotSDKService, resetCopilotSDKService } from '../../../src/agents/copilot-sdk-service';
import { resetSDKLogger } from '../../../src/agents/logger';
import { makeWarmKey } from '../../../src/agents/warm-client-registry';
import { COPILOT_PROVIDER } from '../../../src/agents/sdk-service-registry';
import { createMockSDKModule, createMockSession } from '../helpers/mock-sdk';

vi.mock('../../../src/agents/trusted-folder', async () => {
    const actual = await vi.importActual('../../../src/agents/trusted-folder');
    return { ...actual, ensureFolderTrusted: vi.fn() };
});

vi.mock('../../../src/agents/mcp-config-loader', () => ({
    loadDefaultMcpConfig: vi.fn().mockReturnValue({ success: false, fileExists: false, mcpServers: {} }),
    loadEffectiveMcpConfig: vi.fn().mockReturnValue({ success: true, fileExists: false, configPath: '', mcpServers: {} }),
    mergeMcpConfigs: vi.fn().mockImplementation((base: Record<string, any>, override?: Record<string, any>) => ({ ...base, ...override })),
}));

vi.mock('../../../src/agents/cli-stored-token', () => ({ resolveCliStoredToken: vi.fn().mockResolvedValue(undefined) }));
const createSdkClientMock = vi.fn();
vi.mock('../../../src/agents/sdk-client-factory', () => ({
    createSdkClient: (...args: any[]) => createSdkClientMock(...args),
}));

const WD = '/test/project';
const PROCESS_A = 'process-a';
const PROCESS_B = 'process-b';
const KEY = makeWarmKey(COPILOT_PROVIDER, PROCESS_A);
const KEY_B = makeWarmKey(COPILOT_PROVIDER, PROCESS_B);

function warmSend(service: CopilotSDKService, overrides?: Record<string, unknown>) {
    return service.sendMessage({
        prompt: 'hello',
        workingDirectory: WD,
        warmKey: PROCESS_A,
        timeoutMs: 10000, // non-streaming path
        loadDefaultMcpConfig: false,
        keepWarm: true,
        ...overrides,
    });
}

// ============================================================================
// onWarmStatusChange — registry transitions reach external subscribers (AC-01b)
// ============================================================================

describe('CopilotSDKService.onWarmStatusChange — bridges registry transitions (AC-01b)', () => {
    let service: CopilotSDKService;

    beforeEach(() => {
        resetCopilotSDKService();
        service = CopilotSDKService.getInstance();
        vi.clearAllMocks();
    });

    afterEach(() => {
        service.dispose();
        resetCopilotSDKService();
        resetSDKLogger();
    });

    function wireMock() {
        const mod = createMockSDKModule(() => createMockSession());
        createSdkClientMock.mockImplementation((opts: any) => new mod.MockCopilotClient(opts));
        (service as any).availabilityCache = { available: true, sdkPath: '/fake/sdk' };
        return mod;
    }

    it('delivers active→warm across a warm-eligible send', async () => {
        wireMock();
        const seen: Array<[string, string]> = [];
        service.onWarmStatusChange((key, status) => seen.push([key, status]));

        const result = await warmSend(service);

        expect(result.success).toBe(true);
        expect(seen).toEqual([[KEY, 'active'], [KEY, 'warm']]);
    });

    it('unsubscribe stops further deliveries', async () => {
        wireMock();
        const seen: Array<[string, string]> = [];
        const unsub = service.onWarmStatusChange((key, status) => seen.push([key, status]));

        await warmSend(service); // active, warm
        unsub();
        await (service as any).warmRegistry.evict(KEY); // cold — not delivered

        expect(seen).toEqual([[KEY, 'active'], [KEY, 'warm']]);
    });
});

// ============================================================================
// getWarmStatus — synchronous snapshot read (AC-02)
// ============================================================================

describe('CopilotSDKService.getWarmStatus — current warm snapshot (AC-02)', () => {
    let service: CopilotSDKService;

    beforeEach(() => {
        resetCopilotSDKService();
        service = CopilotSDKService.getInstance();
        vi.clearAllMocks();
    });

    afterEach(() => {
        service.dispose();
        resetCopilotSDKService();
        resetSDKLogger();
    });

    function wireMock() {
        const mod = createMockSDKModule(() => createMockSession());
        createSdkClientMock.mockImplementation((opts: any) => new mod.MockCopilotClient(opts));
        (service as any).availabilityCache = { available: true, sdkPath: '/fake/sdk' };
        return mod;
    }

    it('returns cold for a never-warmed conversation', () => {
        wireMock();
        expect(service.getWarmStatus({ warmKey: PROCESS_A })).toBe('cold');
    });

    it('returns active while a turn holds the key', async () => {
        wireMock();
        const sendP = warmSend(service);
        expect(service.getWarmStatus({ warmKey: PROCESS_A })).toBe('active');
        await sendP;
        // Clean completion parks the client → warm.
        expect(service.getWarmStatus({ warmKey: PROCESS_A })).toBe('warm');
        // A different process key in the same cwd is still cold.
        expect(service.getWarmStatus({ warmKey: PROCESS_B })).toBe('cold');
    });
});

// ============================================================================
// evictWarm — tears down the parked client after a rewind (AC-03)
// ============================================================================

describe('CopilotSDKService.evictWarm — invalidates the warm client (AC-03)', () => {
    let service: CopilotSDKService;

    beforeEach(() => {
        resetCopilotSDKService();
        service = CopilotSDKService.getInstance();
        vi.clearAllMocks();
    });

    afterEach(() => {
        service.dispose();
        resetCopilotSDKService();
        resetSDKLogger();
    });

    function wireMock() {
        const mod = createMockSDKModule(() => createMockSession());
        createSdkClientMock.mockImplementation((opts: any) => new mod.MockCopilotClient(opts));
        (service as any).availabilityCache = { available: true, sdkPath: '/fake/sdk' };
        return mod;
    }

    it('evicts a warm client so the key goes cold and the process is stopped', async () => {
        const { mockClient } = wireMock();
        await warmSend(service);
        expect((service as any).warmRegistry.isWarm(KEY)).toBe(true);

        await service.evictWarm({ warmKey: PROCESS_A });

        expect((service as any).warmRegistry.isWarm(KEY)).toBe(false);
        expect((service as any).warmRegistry.size()).toBe(0);
        expect(mockClient.stop).toHaveBeenCalledTimes(1);
        // After eviction the next send must cold-start a fresh client.
        expect(service.getWarmStatus({ warmKey: PROCESS_A })).toBe('cold');
    });

    it('only evicts the targeted key, leaving other warm clients parked', async () => {
        wireMock();
        await warmSend(service);
        await warmSend(service, { warmKey: PROCESS_B });

        await service.evictWarm({ warmKey: PROCESS_A });

        expect((service as any).warmRegistry.isWarm(KEY)).toBe(false);
        expect((service as any).warmRegistry.isWarm(KEY_B)).toBe(true);
    });

    it('is a quiet no-op for a key with no warm client', async () => {
        wireMock();
        await expect(service.evictWarm({ warmKey: PROCESS_A })).resolves.toBeUndefined();
        expect((service as any).warmRegistry.size()).toBe(0);
    });

    it('no-ops without a warmKey', async () => {
        wireMock();
        await warmSend(service);
        await service.evictWarm({ warmKey: '' });
        // The empty-key guard returns early; the real warm client is untouched.
        expect((service as any).warmRegistry.isWarm(KEY)).toBe(true);
    });
});

// ============================================================================
// Warming disabled (TTL = 0)
// ============================================================================

describe('CopilotSDKService — TTL=0 disables warming (AC-06)', () => {
    let service: CopilotSDKService;

    beforeEach(() => {
        process.env.COC_WARM_CLIENT_TTL_MS = '0';
        resetCopilotSDKService();
        service = CopilotSDKService.getInstance();
        vi.clearAllMocks();
    });

    afterEach(() => {
        delete process.env.COC_WARM_CLIENT_TTL_MS;
        service.dispose();
        resetCopilotSDKService();
        resetSDKLogger();
    });

    it('parks nothing after a send', async () => {
        const mod = createMockSDKModule(() => createMockSession());
        createSdkClientMock.mockImplementation((opts: any) => new mod.MockCopilotClient(opts));
        (service as any).availabilityCache = { available: true, sdkPath: '/fake/sdk' };

        await warmSend(service);

        expect((service as any).warmRegistry.size()).toBe(0);
        // The snapshot read also reports cold when warming is disabled.
        expect(service.getWarmStatus({ warmKey: PROCESS_A })).toBe('cold');
    });
});
