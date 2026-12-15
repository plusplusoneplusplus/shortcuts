import { describe, expect, it, vi } from 'vitest';

vi.unmock('../../../src/react/api/sandboxes');

import { sandboxesApi } from '../../../src/react/api/sandboxes';

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const SANDBOX = { id: 'abc123', title: 'T', state: 'SANDBOX_STATE_READY', repos: ['app'], availableRepos: ['docs'] };

function fake(answers: Record<string, unknown>) {
    const calls: { method: string; body: unknown }[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
        const method = String(url).split('/').pop()!;
        const body = init?.body;
        calls.push({ method, body: JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array)) });
        return json(answers[method] ?? {});
    });
    return { calls, api: sandboxesApi({ apiBase: 'https://h.test/api', fetch }) };
}

describe('sandboxesApi over UpdateSandbox', () => {
    it('restores and parks with a state update', async () => {
        const { calls, api } = fake({ UpdateSandbox: { sandbox: SANDBOX } });
        await api.restore('abc123');
        await api.park('abc123', true);
        expect(calls).toEqual([
            { method: 'UpdateSandbox', body: { sandbox: { id: 'abc123', state: 'SANDBOX_STATE_READY' }, updateMask: 'state' } },
            { method: 'UpdateSandbox', body: { sandbox: { id: 'abc123', state: 'SANDBOX_STATE_PARKED' }, updateMask: 'state', stopChats: true } },
        ]);
    });

    it('adds a repo by sending the full repo list', async () => {
        const { calls, api } = fake({ GetSandbox: { sandbox: SANDBOX }, UpdateSandbox: { sandbox: { ...SANDBOX, repos: ['app', 'docs'], repoDetails: [{ name: 'docs', url: 'u' }] } } });
        const { repo } = await api.addRepo('abc123', 'docs');
        expect(calls.map(c => c.method)).toEqual(['GetSandbox', 'UpdateSandbox']);
        expect(calls[1].body).toEqual({ sandbox: { id: 'abc123', repos: ['app', 'docs'] }, updateMask: 'repos' });
        expect(repo).toMatchObject({ name: 'docs' });
    });
});
