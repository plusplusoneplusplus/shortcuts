import { describe, it, expect, vi } from 'vitest';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { createAddSandboxRepoTool } from '../../src/server/llm-tools/add-sandbox-repo-tool';
import { buildSendToConversationAddon } from '../../src/server/executors/prompt-builder';
import { DocumentCollection } from '../../src/server/storage/document-collection';

const AVAILABLE = [{ url: 'https://github.com/o/tiptap-kit.git', name: 'tiptap-kit', readOnly: false }];

describe('add_sandbox_repo chat tool', () => {
    it('lists the repos it can add and returns where the new one landed', async () => {
        const add = vi.fn(async () => ({
            added: true,
            repo: { url: AVAILABLE[0].url, name: 'tiptap-kit', path: '/sb/tiptap-kit', readOnly: false, setup: { command: 'npm ci', ok: true } },
        }));
        const tool = createAddSandboxRepoTool({ workspaceId: 'sandbox-sb1', available: AVAILABLE, sandboxRepos: { add } });
        expect(tool.name).toBe('add_sandbox_repo');
        expect(tool.description).toContain('Repos you can add: tiptap-kit.');
        expect((tool.parameters as any).properties.repo.enum).toEqual(['tiptap-kit']);
        expect(await (tool.handler as any)({ repo: 'tiptap-kit' }, {})).toEqual({
            name: 'tiptap-kit', path: '/sb/tiptap-kit', added: true, readOnly: false, setup: { command: 'npm ci', ok: true },
        });
        expect(add).toHaveBeenCalledWith('sandbox-sb1', 'tiptap-kit');
    });

    it('returns an error instead of throwing', async () => {
        const tool = createAddSandboxRepoTool({ workspaceId: 'sandbox-sb1', available: AVAILABLE, sandboxRepos: { add: async () => { throw new Error('disk full'); } } });
        expect(await (tool.handler as any)({ repo: 'tiptap-kit' }, {})).toEqual({ error: 'disk full' });
    });

    it('is offered only in a ready sandbox that still has repos to add', () => {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        const records = new DocumentCollection<Record<string, unknown>>(store.getDatabase(), 'sandboxes');
        records.put('_server', 'sbready', { id: 'sbready', status: 'ready', repos: [], available: AVAILABLE });
        records.put('_server', 'sbdone', { id: 'sbdone', status: 'ready', repos: [] });
        const sandboxRepos = { add: vi.fn() };
        const names = (workspaceId: string) => buildSendToConversationAddon(store, workspaceId, vi.fn(), undefined, undefined, { sandboxRepos })
            .tools.map(t => t.name);
        expect(names('sandbox-sbready')).toContain('add_sandbox_repo');
        expect(names('sandbox-sbdone')).not.toContain('add_sandbox_repo');
        expect(names('ws-plain')).not.toContain('add_sandbox_repo');
    });
});
