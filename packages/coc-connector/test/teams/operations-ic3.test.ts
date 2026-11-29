import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeTeamsError } from '@plusplusoneplusplus/coc-native';
const native = vi.hoisted(() => ({ sendTeamsIc3Message: vi.fn(), setTeamsIc3Reaction: vi.fn() }));
vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>(), ...native,
}));
const tenantId = '00000000-0000-0000-0000-000000000010';
const objectId = '00000000-0000-0000-0000-000000000001';
const recipientId = '00000000-0000-0000-0000-000000000002';
function token(patch: Record<string, unknown> = {}): string {
    return `header.${Buffer.from(JSON.stringify({ aud: 'https://ic3.teams.office.com',
        exp: Math.floor(Date.now() / 1000) + 3600, oid: objectId, tid: tenantId, name: 'Fixture', ...patch,
    })).toString('base64url')}.signature`;
}
beforeEach(() => {
    native.sendTeamsIc3Message.mockReset().mockResolvedValue('123');
    native.setTeamsIc3Reaction.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected TypeScript HTTP request'); }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

import { Ic3Operations } from '../../src/teams/ic3/operations-ic3';
import type { TeamsAction, TeamsMessageRef } from '../../src/teams/operations';
const self = { kind: 'self' as const };
const text = { content: 'hello', contentType: 'text' as const };
const reference: TeamsMessageRef = { backend: 'mcp', connectionId: 'connection-one',
    destination: { kind: 'channel', teamId: 'team', channelId: 'channel' }, messageId: 'reply/id', rootMessageId: 'root' };
function setup(patch: Partial<ConstructorParameters<typeof Ic3Operations>[0]> = {}) {
    const acquire = vi.fn(async () => token());
    const operations = new Ic3Operations({ region: 'amer', connectionId: 'connection-one', acquireToken: acquire, ...patch });
    return { operations, acquire };
}
describe('IC3 operation routing', () => {
    it.each([
        { kind: 'send', destination: { kind: 'chat', chatId: 'chat' }, body: text },
        { kind: 'send', destination: reference.destination, body: text },
        { kind: 'send', destination: self, body: { ...text, mentions: [] } },
        { kind: 'send', destination: self, body: { ...text, mentions: [{ id: objectId, displayName: 'Test Account' }] } },
        { kind: 'reply', parent: reference, body: text },
        { kind: 'react', message: { ...reference, backend: 'graph' }, reaction: 'like' },
        { kind: 'react', message: { ...reference, connectionId: 'connection-two' }, reaction: 'like' },
        { kind: 'react', message: { ...reference, messageId: '' }, reaction: 'like' },
        { kind: 'react', message: { ...reference, destination: self }, reaction: 'like' },
        { kind: 'react', message: { ...reference, destination: { kind: 'chat', chatId: 'chat' } }, reaction: 'like' },
    ] satisfies TeamsAction[])('rejects unsupported action %# before authentication', async action => {
        const { operations, acquire } = setup();
        expect(operations.support(action).supported).toBe(false);
        const pending = action.kind === 'send' ? operations.send(action.destination, action.body)
            : action.kind === 'reply' ? operations.reply(action.parent, action.body)
                : operations.react(action.message, action.reaction);
        await expect(pending).rejects.toMatchObject({ backend: 'ic3', outcome: 'not-attempted' });
        expect(acquire).not.toHaveBeenCalled();
        expect(native.sendTeamsIc3Message).not.toHaveBeenCalled();
        expect(native.setTeamsIc3Reaction).not.toHaveBeenCalled();
    });


    it('isolates regions and credentials across adapters', async () => {
        for (const region of ['amer', 'emea', 'apac'] as const) {
            const { operations, acquire } = setup({ region });
            await operations.send(self, text);
            await operations.react(reference, 'like');
            expect(acquire).toHaveBeenCalledOnce();
        }
        expect(native.sendTeamsIc3Message.mock.calls.map(([options]) => options.region)).toEqual(['amer', 'emea', 'apac']);
        expect(native.setTeamsIc3Reaction.mock.calls.map(([options]) => options.region)).toEqual(['amer', 'emea', 'apac']);
    });
    it('requires proven primary identity when requested by the caller', async () => {
        const { operations, acquire } = setup({ requireAccountMatch: true });
        await expect(operations.send(self, text)).rejects.toMatchObject({ code: 'authentication' });
        await expect(operations.react(reference, 'like')).rejects.toMatchObject({ code: 'authentication' });
        expect(acquire).not.toHaveBeenCalled();
    });
    it('does not treat a reaction credential as sender identity', async () => {
        const { operations } = setup({ acquireToken: async () => token({ oid: undefined, name: undefined }) });
        await operations.react(reference, 'like');
        await expect(operations.send(self, text)).rejects.toMatchObject({ code: 'authentication' });
        expect(native.setTeamsIc3Reaction).toHaveBeenCalledOnce();
        expect(native.sendTeamsIc3Message).not.toHaveBeenCalled();
    });
    it.each(['mcp', 'ic3'] as const)('uses the exact %s message rather than its thread root for Likes', async backend => {
        const { operations } = setup();
        await operations.react({ ...reference, backend }, 'like');
        expect(native.setTeamsIc3Reaction.mock.calls[0][1]).toEqual({ conversationId: 'channel', messageId: 'reply/id', reaction: 'like' });
    });
    it.each(['send', 'react'])('honors cancellation before credentials for %s', async kind => {
        const { operations, acquire } = setup();
        const ctx = { signal: AbortSignal.abort() };
        await expect(kind === 'send' ? operations.send(self, text, ctx) : operations.react(reference, 'like', ctx))
            .rejects.toMatchObject({ outcome: 'not-attempted' });
        expect(acquire).not.toHaveBeenCalled();
    });
});
