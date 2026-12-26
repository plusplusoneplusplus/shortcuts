import { EventEmitter } from 'events';
import { describe, expect, it } from 'vitest';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { createFrontEventHandler } from '../../src/server/front-events';
import { frontRegistrations, type FrontRegistrationDeps } from '../../src/server/front-registrations';
import { ServerChangeFeed } from '../../src/server/rpc/change-feed';
import { FrontSchedules } from '../../src/server/schedule/front-schedules';

describe('front registrations', () => {
    const store = { getWorkspaces: async () => [] } as unknown as ProcessStore;
    const deps: FrontRegistrationDeps = {
        admin: { broadcast: () => undefined, importSteps: {} as FrontRegistrationDeps['admin']['importSteps'] },
        dataDir: '/data', store,
        schedules: new FrontSchedules(new EventEmitter() as never, '/data', { configured: false } as never),
        canvasExtensionHosts: { registration: () => ({}) } as FrontRegistrationDeps['canvasExtensionHosts'],
        repoTreeService: { resolveRepoRecord: async () => undefined },
        getWsServer: () => undefined,
        config: () => ({}) as ResolvedCLIConfig,
        cronEnabled: false,
        messaging: {},
        changes: new ServerChangeFeed(),
        chats: { store },
        projects: { store } as FrontRegistrationDeps['projects'],
        dreams: {},
        projectReplies: {},
        projectUpkeep: {},
        agentProviders: undefined,
        turns: {} as FrontRegistrationDeps['turns'],
        completionAi: undefined,
    };

    // Subsets, so a new registration never has to edit this test.
    it('name the events and queries coc-server sends, each once', () => {
        const registrations = frontRegistrations(deps);
        expect(() => createFrontEventHandler(registrations)).not.toThrow();
        const names = (of: 'events' | 'queries') => registrations.flatMap(r => Object.keys(r[of] ?? {}));
        expect(new Set(names('queries')).size).toBe(names('queries').length);
        expect(names('events')).toEqual(expect.arrayContaining(['accounts-changed', 'git-changed', 'page-comments-changed', 'repo-preferences-changed', 'schedule-changed']));
        expect(names('queries')).toEqual(expect.arrayContaining([
            'account-context', 'chat-context', 'data-dir', 'extension-context', 'github-repos', 'github-token-store',
            'project-clone', 'project-clones', 'pull-request-scope', 'schedule-task',
        ]));
        const fields = Object.fromEntries(registrations.flatMap(r => Object.entries(r.events ?? {})).map(([name, e]) => [name, e.fields]));
        expect(fields).toMatchObject({
            'accounts-changed': [], 'git-changed': ['repoId', 'trigger'], 'page-comments-changed': ['workspaceId', 'processId'],
            'repo-preferences-changed': ['workspaceId'], 'schedule-changed': ['workspaceId'],
        });
    });

    it('answer the fixed queries as before', async () => {
        const queries = Object.assign({}, ...frontRegistrations(deps).map(r => r.queries ?? {}));
        expect(await queries['data-dir']({})).toEqual({ dataDir: '/data' });
        expect(await queries['pull-request-scope']({})).toBeUndefined();
        expect(await queries['pull-request-scope']({ repoId: 'none' })).toBeNull();
        expect(await queries['github-repos']({})).toBeUndefined();
        expect(await queries['account-context']({ root: '' })).toBeUndefined();
    });
});
