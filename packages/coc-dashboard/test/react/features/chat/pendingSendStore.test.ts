import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

afterEach(() => vi.restoreAllMocks());

beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    vi.resetModules();
});

describe('pending send recovery', () => {
    it('keeps recovery in memory when storage throws, including acknowledgement cleanup', async () => {
        const store = await import('../../../../src/react/features/chat/hooks/pendingSendStore');
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Full'); });
        const id = store.savePendingSend('chat', 'in memory');
        store.releasePendingSend(id);
        const recover = vi.fn();
        store.recoverPendingSends('chat', recover);
        expect(recover).toHaveBeenCalledWith(['in memory']);
        recover.mockClear();
        store.recoverPendingSends('chat', recover);
        expect(recover).not.toHaveBeenCalled();
        const sent = store.savePendingSend('chat', 'sent');
        store.removePendingSend(sent);
        store.recoverPendingSends('chat', recover);
        expect(recover).not.toHaveBeenCalled();
    });
    it('recovers unconfirmed text after a reload after the newer saved draft, once', async () => {
        const store = await import('../../../../src/react/features/chat/hooks/pendingSendStore');
        const drafts = await import('../../../../src/react/features/chat/hooks/useDraftStore');
        const sent = store.savePendingSend('owner|chat', 'first message');
        store.savePendingSend('owner|chat', 'second message');
        drafts.setDraft('owner|chat', 'newer draft', 'ask');
        expect(drafts.getDraft('owner|chat')?.text).toBe('newer draft');
        store.removePendingSend(sent);
        vi.resetModules(); // Reload loses live requests but keeps browser storage.
        const reloaded = await import('../../../../src/react/features/chat/hooks/useDraftStore');
        expect(reloaded.getDraft('owner|chat')?.text).toBe('newer draft\n\nsecond message');
        expect(reloaded.getDraft('owner|chat')?.text).toBe('newer draft\n\nsecond message');
        expect(reloaded.getDraft('other-owner|chat')).toBeNull();
    });

    it('recovers into an empty composer and does not restore acknowledged sends', async () => {
        const store = await import('../../../../src/react/features/chat/hooks/pendingSendStore');
        store.savePendingSend('chat', 'still waiting');
        const id = store.savePendingSend('chat', 'acknowledged');
        store.removePendingSend(id);
        vi.resetModules();
        const drafts = await import('../../../../src/react/features/chat/hooks/useDraftStore');
        expect(drafts.getDraft('chat')?.text).toBe('still waiting');
    });
});
