import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from '../src/loader';
import { loadNativeSharedGit, nativeSharedGitStatus, normalizeRemoteUrl } from '../src/shared-git';
import { loadNativePullRequests, nativePullRequestsStatus, parsePullRequestUrl } from '../src/pull-requests';
import { loadNativeEditor, nativeEditorStatus, relocateAnchorPosition } from '../src/shared-editor';

vi.mock('../src/loader', async importOriginal => {
    const original = await importOriginal<typeof import('../src/loader')>();
    return { ...original, loadNativeAddon: vi.fn(), nativeAddonStatus: vi.fn() };
});

beforeEach(() => {
    vi.mocked(loadNativeAddon).mockReturnValue({});
    vi.mocked(nativeAddonStatus).mockReturnValue({ loaded: true, binaryPath: '/fixture/addon.node' });
});

describe('shared Git capability loading', () => {
    it('rejects an addon missing the capability instead of using TS', () => {
        expect(() => loadNativeSharedGit()).toThrow(NativeAddonLoadError);
        expect(nativeSharedGitStatus().loaded).toBe(false);
    });

    it('does not turn missing binaries into empty URLs', () => {
        vi.mocked(loadNativeAddon).mockImplementation(() => {
            throw new NativeAddonLoadError('missing fixture binary');
        });
        vi.mocked(nativeAddonStatus).mockReturnValue({ loaded: false, reason: 'missing fixture binary' });
        expect(() => normalizeRemoteUrl('https://host/repo')).toThrow(/missing fixture binary/);
        expect(nativeSharedGitStatus().loaded).toBe(false);
    });

    it('rejects missing PR detection rather than reporting no PR', () => {
        expect(() => loadNativePullRequests()).toThrow(NativeAddonLoadError);
        expect(nativePullRequestsStatus().loaded).toBe(false);
        vi.mocked(loadNativeAddon).mockImplementation(() => {
            throw new NativeAddonLoadError('missing fixture binary');
        });
        vi.mocked(nativeAddonStatus).mockReturnValue({ loaded: false, reason: 'missing fixture binary' });
        expect(() => parsePullRequestUrl('https://github.com/o/r/pull/1')).toThrow(/missing fixture binary/);
        expect(nativePullRequestsStatus().loaded).toBe(false);
    });

    it('rejects stale editor addons without claiming an anchor was not found', () => {
        expect(() => loadNativeEditor()).toThrow(NativeAddonLoadError);
        expect(nativeEditorStatus().loaded).toBe(false);
        vi.mocked(loadNativeAddon).mockImplementation(() => {
            throw new NativeAddonLoadError('missing fixture binary');
        });
        expect(() => relocateAnchorPosition('text', { selectedText: 'text', contextBefore: '', contextAfter: '', originalLine: 1, textHash: '' }))
            .toThrow(/missing fixture binary/);
    });
});
