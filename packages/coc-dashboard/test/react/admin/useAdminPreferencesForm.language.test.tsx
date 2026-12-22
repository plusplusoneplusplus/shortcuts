import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { patchUserPreferences, server } = vi.hoisted(() => ({
    patchUserPreferences: vi.fn(async () => ({})),
    server: { isRemote: false, client: undefined },
}));
vi.mock('../../../src/react/api/settings', () => ({ patchUserPreferences, updateServerConfig: vi.fn(async () => ({})) }));
vi.mock('../../../src/react/admin/adminTarget', () => ({ useAdminServer: () => server }));

import { useAdminPreferencesForm } from '../../../src/react/admin/useAdminPreferencesForm';

const original = window.location;
const reload = vi.fn();
beforeEach(() => {
    vi.clearAllMocks();
    server.isRemote = false;
    Object.defineProperty(window, 'location', { configurable: true, value: { href: original.href, reload } });
});
afterEach(() => { Object.defineProperty(window, 'location', { configurable: true, value: original }); });

async function pick(language: 'en' | 'zh-Hans', saved?: string) {
    const addToast = vi.fn();
    const { result } = renderHook(() => useAdminPreferencesForm({ addToast }));
    act(() => { result.current.hydrateFromConfig({}); result.current.hydrateFromPreferences({ language: saved }); });
    act(() => result.current.setLanguageSetting(language));
    const dirty = result.current.appearanceDirty;
    await act(async () => { await result.current.handleSaveAppearance(); });
    return { dirty, result };
}

describe('language setting', () => {
    it('saves the choice and reloads the page in the new language', async () => {
        const { dirty } = await pick('zh-Hans');
        expect(dirty).toBe(true);
        expect(patchUserPreferences).toHaveBeenCalledWith(expect.objectContaining({ language: 'zh-Hans' }), undefined);
        expect(reload).toHaveBeenCalledTimes(1);
    });

    it('does not reload when the language stays the same', async () => {
        const { dirty } = await pick('en', 'en');
        expect(dirty).toBe(false);
        expect(reload).not.toHaveBeenCalled();
    });

    it("does not reload for another machine's setting", async () => {
        server.isRemote = true;
        await pick('zh-Hans');
        expect(patchUserPreferences).toHaveBeenCalled();
        expect(reload).not.toHaveBeenCalled();
    });

    it('does not reload when the save fails', async () => {
        patchUserPreferences.mockRejectedValueOnce(new Error('offline'));
        const { result } = await pick('zh-Hans');
        expect(reload).not.toHaveBeenCalled();
        expect(result.current.appearanceDirty).toBe(true);
    });
});
