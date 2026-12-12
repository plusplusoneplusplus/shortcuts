/**
 * Unit tests for resolveFollowUpMode helper.
 *
 * The resolver is the single source of truth for "what mode does this
 * follow-up run in?". Explicit > process.metadata.mode > 'ask', except that a
 * terminal persisted mode (sentinel) beats an explicit mode.
 */

import { describe, it, expect, vi } from 'vitest';
import { resolveFollowUpMode } from '../../../src/server/executors/follow-up-mode';

function makeStore(metadataMode?: unknown, throws = false) {
    return {
        getProcess: vi.fn(async () => {
            if (throws) throw new Error('store error');
            return {
                id: 'p',
                status: 'completed',
                startTime: new Date(),
                promptPreview: '',
                ...(metadataMode === undefined ? {} : { metadata: { mode: metadataMode } }),
            } as any;
        }),
    } as any;
}

describe('resolveFollowUpMode', () => {
    it('returns the explicit mode when provided', async () => {
        const store = makeStore('autopilot');
        await expect(resolveFollowUpMode(store, 'p', 'autopilot')).resolves.toBe('autopilot');
    });

    it('normalizes explicit legacy plan mode to ask', async () => {
        const store = makeStore('autopilot');
        await expect(resolveFollowUpMode(store, 'p', 'plan')).resolves.toBe('ask');
    });

    it('returns the explicit mode when the store throws', async () => {
        const store = makeStore(undefined, true);
        await expect(resolveFollowUpMode(store, 'p', 'autopilot')).resolves.toBe('autopilot');
    });

    it('normalizes legacy process metadata.mode plan to ask', async () => {
        const store = makeStore('plan');
        await expect(resolveFollowUpMode(store, 'p')).resolves.toBe('ask');
    });

    it('returns ask when process is missing', async () => {
        const store = {
            getProcess: vi.fn(async () => undefined),
        } as any;
        await expect(resolveFollowUpMode(store, 'missing')).resolves.toBe('ask');
    });

    it('returns ask when metadata.mode is absent', async () => {
        const store = makeStore(undefined);
        await expect(resolveFollowUpMode(store, 'p')).resolves.toBe('ask');
    });

    it('returns ask when metadata.mode is not a valid ChatMode', async () => {
        const store = makeStore('garbage');
        await expect(resolveFollowUpMode(store, 'p')).resolves.toBe('ask');
    });

    it('rejects an invalid explicit mode and falls through to metadata', async () => {
        const store = makeStore('autopilot');
        // Caller forced an invalid value (via `any`) — must fall through.
        await expect(resolveFollowUpMode(store, 'p', 'bogus' as any)).resolves.toBe('autopilot');
    });

    it('returns ask when the store throws', async () => {
        const store = makeStore(undefined, true);
        await expect(resolveFollowUpMode(store, 'p')).resolves.toBe('ask');
    });

    // Sentinel is retired: an existing Sentinel chat continues as Ask and can switch.
    it('continues a retired sentinel chat as ask and honours an explicit mode', async () => {
        await expect(resolveFollowUpMode(makeStore('sentinel'), 'p')).resolves.toBe('ask');
        await expect(resolveFollowUpMode(makeStore('sentinel'), 'p', 'autopilot')).resolves.toBe('autopilot');
    });

    it('does not treat non-terminal modes as sticky', async () => {
        for (const persisted of ['ask', 'autopilot', 'ralph'] as const) {
            const store = makeStore(persisted);
            await expect(resolveFollowUpMode(store, 'p', 'autopilot')).resolves.toBe('autopilot');
        }
    });

    it('accepts all valid ChatMode values from metadata', async () => {
        for (const mode of ['ask', 'autopilot', 'ralph'] as const) {
            const store = makeStore(mode);
            await expect(resolveFollowUpMode(store, 'p')).resolves.toBe(mode);
        }
    });
});
