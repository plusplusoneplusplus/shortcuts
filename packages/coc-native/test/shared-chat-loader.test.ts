import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from '../src/loader';
import * as native from '../src/shared-chat';

vi.mock('../src/loader', async importOriginal => {
    const original = await importOriginal<typeof import('../src/loader')>();
    return { ...original, loadNativeAddon: vi.fn(), nativeAddonStatus: vi.fn() };
});

beforeEach(() => {
    vi.mocked(loadNativeAddon).mockReturnValue({});
    vi.mocked(nativeAddonStatus).mockReturnValue({ loaded: true, binaryPath: '/fixture/addon.node' });
});

const calls = [
    () => native.loadNativeSharedChat(),
    () => native.visiblePromptText(undefined),
    () => native.buildPromptPreview(null),
    () => native.attachedFileBlocks(undefined),
    () => native.stripAttachedFileBlocks(''),
    () => native.chatDisplayTitle(undefined),
    () => native.parseSseBlock(''),
    () => native.parseSseBuffer(''),
];

describe('shared chat capability loading', () => {
    it('rejects an old addon without any browser fallback, even for empty inputs', () => {
        for (const call of calls) expect(call).toThrow(/shared chat capability/);
        expect(native.nativeSharedChatStatus()).toMatchObject({
            loaded: false, reason: 'Missing shared chat capability',
        });
    });

    it('preserves missing binary errors', () => {
        vi.mocked(loadNativeAddon).mockImplementation(() => {
            throw new NativeAddonLoadError('missing fixture binary');
        });
        vi.mocked(nativeAddonStatus).mockReturnValue({ loaded: false, reason: 'missing fixture binary' });
        for (const call of calls) expect(call).toThrow(/missing fixture binary/);
        expect(native.nativeSharedChatStatus().loaded).toBe(false);
    });
});
