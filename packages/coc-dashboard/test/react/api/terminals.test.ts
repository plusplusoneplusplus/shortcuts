import { afterEach, describe, expect, it, vi } from 'vitest';
import { CocClient } from '../../../src/react/api/coc-client';

vi.unmock('../../../src/react/api/terminals');
const { isTerminalNotFound, terminals } = await import('../../../src/react/api/terminals');

const JSON_HEADERS = { 'content-type': 'application/json' };

function clientWith(answer: (method: string, body: any) => Response) {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        const method = String(url).split('/').pop()!;
        const raw = init?.body;
        const body = raw ? JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array)) : {};
        return answer(method, body);
    });
    const client = new CocClient({ baseUrl: 'https://box.example', fetch: fetchMock as unknown as typeof fetch });
    return { client, fetchMock };
}

afterEach(() => vi.restoreAllMocks());

describe('terminals over ServerService', () => {
    it('lists sessions in the old shape', async () => {
        const { client, fetchMock } = clientWith(() => new Response(JSON.stringify({
            terminals: [
                { id: 's1', repoId: 'ws', status: 'running', cols: 80, rows: 24, pid: 7, cwd: '/w', title: 'bash', createdAt: '2026-12-14T00:00:00Z' },
                { id: 's2', repoId: 'ws', status: 'exited', exitCode: 0, exitedAt: '2026-12-14T00:01:00Z' },
            ],
        }), { headers: JSON_HEADERS }));
        const sessions = await terminals(client).list('ws');
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://box.example/rpc/coc.v1.ServerService/ListTerminals');
        expect(sessions[0]).toMatchObject({ id: 's1', workspaceId: 'ws', status: 'running', pid: 7, cwd: '/w', title: 'bash', createdAt: Date.parse('2026-12-14T00:00:00Z') });
        expect(sessions[1]).toMatchObject({ id: 's2', status: 'exited', exitCode: 0, pid: null, exitedAt: Date.parse('2026-12-14T00:01:00Z') });
    });

    it('restarts with the fallback notice and reports NOT_FOUND on delete', async () => {
        const { client } = clientWith((method) => method === 'RestartTerminal'
            ? new Response(JSON.stringify({ terminal: { id: 's3', repoId: 'ws', status: 'running' }, notice: 'Previous directory is gone' }), { headers: JSON_HEADERS })
            : new Response(JSON.stringify({ code: 'not_found', message: 'Terminal session not found' }), { status: 404, headers: JSON_HEADERS }));
        const restarted = await terminals(client).restart('ws', 's2');
        expect(restarted).toMatchObject({ session: { id: 's3', status: 'running' }, cwdFallback: true, notice: 'Previous directory is gone' });
        const err = await terminals(client).delete('ws', 's9').catch((e: unknown) => e);
        expect(isTerminalNotFound(err)).toBe(true);
    });
});
