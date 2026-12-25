import { ChatService, SandboxService } from '@plusplusoneplusplus/coc-api';
import { Code } from '@connectrpc/connect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRpcClient } from '../../../src/react/api/rpc';

const parse = (body: unknown) => JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array));
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const tz = process.env.TZ;

describe("createRpcClient and the browser's time zone", () => {
    beforeEach(() => { process.env.TZ = 'America/Phoenix'; });
    afterEach(() => { process.env.TZ = tz; });

    it('goes with what the user writes to an agent, and with nothing else', async () => {
        const fetch = vi.fn(async (_url: string, _init?: RequestInit) => json({}));
        const target = { apiBase: 'http://server.test/api', fetch };
        const chats = createRpcClient(ChatService, target);
        await chats.sendMessage({ chatId: 'c', text: 'Hi' });
        await chats.createChat({ task: { type: 'chat' } });
        await createRpcClient(SandboxService, target).createSandboxThread({ projectId: 'p', content: 'Go' });
        await chats.stopChat({ id: 'c' });
        expect(fetch.mock.calls.map(([, init]) => parse(init!.body).timeZone)).toEqual(['America/Phoenix', 'America/Phoenix', 'America/Phoenix', undefined]);
    });

    it('shows when a GitHub limit ends in it, and passes other errors on', async () => {
        const failing = (message: string) => createRpcClient(ChatService, {
            apiBase: 'http://server.test/api',
            fetch: async () => json({ code: 'resource_exhausted', message }, 429),
        }).sendMessage({ chatId: 'c', text: 'Hi' });
        const limit = "GitHub's request limit for this account is used up until 2026-12-21T09:07:00Z.";
        await expect(failing(limit)).rejects.toMatchObject({
            code: Code.ResourceExhausted, rawMessage: expect.stringMatching(/used up until .*2:07\s?AM\.$/),
        });
        await expect(failing('Busy since 2026-12-21T09:07:00Z')).rejects.toMatchObject({ rawMessage: 'Busy since 2026-12-21T09:07:00Z' });
    });
});
