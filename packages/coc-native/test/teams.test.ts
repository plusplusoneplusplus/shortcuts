import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeTeamsError, TeamsIc3Session, loadNativeTeams, decodeNativeTeamsError } from '../src/teams';
import type { TeamsIc3Credential, TeamsIc3CredentialProvider } from '../src/teams';

const tenantId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const credential = (): TeamsIc3Credential => ({ token: 'synthetic-token', expiresAtMs: Date.now() + 3600_000, tenantId, userId, displayName: 'Fixture' });
const sessions: TeamsIc3Session[] = [];
function session(provider: TeamsIc3CredentialProvider = { getCredential: async () => credential() }, options = {}) {
    const value = new TeamsIc3Session({ region: 'amer', credentials: provider, ...options });
    sessions.push(value);
    return value;
}
afterEach(() => { sessions.splice(0).forEach(value => value.dispose()); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('built IC3 session and credential provider', () => {
    it('exposes one native session and four methods without operation or write handles', () => {
        const addon = loadNativeTeams();
        expect(Object.getOwnPropertyNames(addon.NativeTeamsIc3Session.prototype).sort())
            .toEqual(['cancel', 'connect', 'constructor', 'dispose', 'request']);
    });
    it('does not acquire credentials at construction and pins the provider account at connect', async () => {
        const getCredential = vi.fn(async () => credential());
        const value = session({ getCredential });
        expect(getCredential).not.toHaveBeenCalled();
        await expect(value.connect()).resolves.toEqual({ tenantId, userId });
        expect(getCredential).toHaveBeenCalledExactlyOnceWith({ purpose: 'read', forceRefresh: false, signal: expect.any(AbortSignal) });
        await expect(value.connect()).rejects.toMatchObject({ code: 'InvalidTarget' });
    });
    it.each([0, 99, 30_001, NaN, Infinity, 1.5])('rejects invalid session timeout %s', timeoutMs => {
        expect(() => session(undefined, { timeoutMs })).toThrow(NativeTeamsError);
    });
    it.each([
        { token: '' }, { token: 'unsafe token' }, { expiresAtMs: 0 },
        { expiresAtMs: Infinity }, { expiresAtMs: NaN }, { expiresAtMs: Number.MAX_VALUE },
        { userId: '' }, { tenantId: ' ' },
    ])('rejects invalid provider metadata %j without network work', async patch => {
        await expect(session({ getCredential: async () => ({ ...credential(), ...patch }) }).connect())
            .rejects.toMatchObject({ delivery: 'NotAttempted' });
    });
    it('sanitizes provider failures', async () => {
        const value = session({ getCredential: async () => { throw new Error('private-token'); } });
        await expect(value.connect()).rejects.toMatchObject({ code: 'Authentication', message: 'Teams operation failed: Authentication (NotAttempted).' });
    });
    it.each(['read', 'write'] as const)('rejects account changes before %s network dispatch', async purpose => {
        const getCredential = vi.fn().mockResolvedValueOnce(credential()).mockResolvedValue({ ...credential(), userId: 'other-account' });
        const value = session({ getCredential });
        await value.connect();
        await expect(value.request(purpose === 'read' ? { kind: 'listChats' } : {
            kind: 'setReaction', conversationId: '48:notes', messageId: '123', reaction: 'like',
        })).rejects.toMatchObject({ code: 'Authentication', delivery: 'NotAttempted' });
        expect(getCredential.mock.calls[1][0]).toMatchObject({ purpose, forceRefresh: false });
    });
    const writes = [
        { kind: 'editMessage', conversationId: '48:notes', messageId: '123', content: { type: 'text', value: 'edited' } },
        { kind: 'deleteMessage', conversationId: '48:notes', messageId: '123' },
        { kind: 'removeReaction', conversationId: '48:notes', messageId: '123', reaction: 'like' },
        { kind: 'sendTyping', conversationId: '19:chat@thread.v2' },
        { kind: 'markRead', conversationId: '48:notes', upToMessageId: '123' },
    ] as const;
    it.each(writes)('acquires a write credential and pins the account for $kind', async request => {
        const getCredential = vi.fn().mockResolvedValueOnce(credential()).mockResolvedValue({ ...credential(), userId: 'other-account' });
        const value = session({ getCredential });
        await value.connect();
        await expect(value.request(request)).rejects.toMatchObject({ code: 'Authentication', delivery: 'NotAttempted' });
        expect(getCredential.mock.calls[1][0]).toMatchObject({ purpose: 'write', forceRefresh: false });
    });
    it.each(writes)('rejects an empty target for $kind before credential acquisition', async request => {
        const getCredential = vi.fn(async () => credential());
        const value = session({ getCredential });
        await value.connect();
        await expect(value.request({ ...request, conversationId: '' })).rejects.toMatchObject({ code: 'InvalidTarget' });
        expect(getCredential).toHaveBeenCalledOnce();
    });
    it('rejects requests before connect and invalid targets before credential acquisition', async () => {
        const getCredential = vi.fn(async () => credential());
        const value = session({ getCredential });
        await expect(value.request({ kind: 'listChats' })).rejects.toMatchObject({ code: 'InvalidTarget' });
        await value.connect();
        await expect(value.request({ kind: 'readMessages', conversationId: '' })).rejects.toMatchObject({ code: 'InvalidTarget' });
        expect(getCredential).toHaveBeenCalledOnce();
    });
    it.each(['cancel', 'dispose', 'timeout'])('stops pending credentials on %s and ignores a late result', async mode => {
        let release!: (value: TeamsIc3Credential) => void;
        const getCredential = vi.fn().mockResolvedValueOnce(credential()).mockImplementation(() => new Promise(resolve => { release = resolve; }));
        const value = session({ getCredential });
        await value.connect();
        const controller = new AbortController();
        const pending = value.request({ kind: 'setReaction', conversationId: '48:notes', messageId: '123', reaction: 'like' }, { signal: controller.signal, timeoutMs: 100 });
        const failure = expect(pending).rejects.toMatchObject({ code: mode === 'timeout' ? 'Timeout' : mode === 'dispose' ? 'Closed' : 'Cancelled', delivery: 'NotAttempted' });
        await vi.waitFor(() => expect(getCredential).toHaveBeenCalledTimes(2));
        const signal = getCredential.mock.calls[1][0].signal;
        if (mode === 'cancel') controller.abort();
        if (mode === 'dispose') value.dispose();
        await failure;
        expect(signal.aborted).toBe(true);
        release(credential());
        if (mode !== 'dispose') {
            getCredential.mockRejectedValue(new Error('no-network'));
            await expect(value.request({ kind: 'listChats' })).rejects.toMatchObject({ code: 'Authentication' });
        }
    });
    it.each(['cancel', 'dispose', 'timeout'])('stops connection credential acquisition on %s', async mode => {
        let release!: (value: TeamsIc3Credential) => void;
        const getCredential = vi.fn((_request: Parameters<TeamsIc3CredentialProvider['getCredential']>[0]) => new Promise<TeamsIc3Credential>(resolve => { release = resolve; }));
        const value = session({ getCredential }, { timeoutMs: 100 });
        const controller = new AbortController();
        const pending = value.connect(controller.signal);
        const failure = expect(pending).rejects.toMatchObject({ code: mode === 'timeout' ? 'Timeout' : mode === 'dispose' ? 'Closed' : 'Cancelled', delivery: 'NotAttempted' });
        if (mode === 'cancel') controller.abort();
        if (mode === 'dispose') value.dispose();
        await failure;
        expect(getCredential.mock.calls[0][0].signal.aborted).toBe(true);
        release(credential());
        await expect(value.request({ kind: 'listChats' })).rejects.toMatchObject({ code: 'Closed' });
    });
    it('cancels one request without cancelling another credential acquisition', async () => {
        const getCredential = vi.fn().mockResolvedValueOnce(credential()).mockImplementation(() => new Promise(() => {}));
        const value = session({ getCredential });
        await value.connect();
        const controller = new AbortController();
        const first = value.request({ kind: 'listChats' }, { signal: controller.signal });
        const second = value.request({ kind: 'listChats' });
        const firstFailure = expect(first).rejects.toMatchObject({ code: 'Cancelled' });
        const secondFailure = expect(second).rejects.toMatchObject({ code: 'Closed' });
        await vi.waitFor(() => expect(getCredential).toHaveBeenCalledTimes(3));
        controller.abort();
        await firstFailure;
        // Native threads invoke the credential callback, so the two request calls may arrive in either order.
        expect(getCredential.mock.calls.slice(1).map(([options]) => options.signal.aborted).sort()).toEqual([false, true]);
        value.dispose();
        await secondFailure;
    });
    it('does not acquire credentials for an already cancelled connection', async () => {
        const getCredential = vi.fn(async () => credential());
        await expect(session({ getCredential }).connect(AbortSignal.abort())).rejects.toMatchObject({ code: 'Cancelled' });
        expect(getCredential).not.toHaveBeenCalled();
    });
    it('preserves safe delivery and retry metadata', () => {
        expect(() => decodeNativeTeamsError(new Error('[teams-sdk:RateLimited:Rejected:429:2000] private')))
            .toThrow(expect.objectContaining({ code: 'RateLimited', delivery: 'Rejected', status: 429, retryAfterMs: 2000 }));
    });
});
