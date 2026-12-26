import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { disposeLanguageServersForWorkspace, getActiveLanguageServerHost } from '../../../src/server/language-servers/active';
import { createFrontLanguageServers, languageServerContextFrontRegistration } from '../../../src/server/language-servers/front-language-servers';

const session = { sessionId: 's1', status: 'ready' };

describe('language servers that coc-server owns', () => {
    it('is the host for the rest of the server until it closes', async () => {
        const answers: Record<string, unknown> = { states: [session], retry: true };
        const call = vi.fn(async (_store: string, op: string) => (answers[op] ?? null) as never);
        const front = createFrontLanguageServers({ call, upgrade: vi.fn() });
        const host = getActiveLanguageServerHost()!;
        expect(await host.listStates('ws')).toEqual([session]);
        expect(await host.retry('ws', 's1')).toBe(true);
        await host.configChanged('ws');
        await disposeLanguageServersForWorkspace('ws');
        expect(call.mock.calls.map(([store, op, body]: unknown[]) => [store, op, body])).toEqual([
            ['language_servers', 'states', { repoId: 'ws', sessionId: undefined }],
            ['language_servers', 'retry', { repoId: 'ws', sessionId: 's1' }],
            ['language_servers', 'config-changed', { repoId: 'ws', sessionId: undefined }],
            ['language_servers', 'dispose', { repoId: 'ws', sessionId: undefined }],
        ]);
        await front.dispose();
        expect(getActiveLanguageServerHost()).toBeUndefined();
    });

    it('keeps the newer host when an older one closes, and does nothing without one', async () => {
        const start = () => createFrontLanguageServers({ call: vi.fn(), upgrade: vi.fn() });
        const older = start();
        const newer = start();
        const host = getActiveLanguageServerHost();
        await older.dispose();
        expect(getActiveLanguageServerHost()).toBe(host);
        await newer.dispose();
        await expect(disposeLanguageServersForWorkspace('ws')).resolves.toBeUndefined();
    });

    it('says where a repo is, how many servers may run and what CoC ships', async () => {
        const store = { getWorkspaces: async () => [{ id: 'ws', name: 'Repo', rootPath: '/repo' }] };
        const config = () => ({ languageServers: { maxSessions: 5, maxSessionsPerWorkspace: 2 } }) as never;
        const query = languageServerContextFrontRegistration({ dataDir: 'data', store, config }).queries!['language-server-context'];
        const known = await query({ repoId: 'ws', bundled: ['typescript/package.json', 'no-such-package'] });
        expect(known).toMatchObject({ dataDir: path.resolve('data'), rootPath: '/repo', maxSessions: 5, maxSessionsPerWorkspace: 2, facts: { nodePath: process.execPath } });
        expect(Object.keys((known as { facts: { bundled: object } }).facts.bundled)).toEqual(['typescript/package.json']);
        expect(await query({ repoId: 'none', bundled: [] })).toMatchObject({ rootPath: undefined });
    });
});
