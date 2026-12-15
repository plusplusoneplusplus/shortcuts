/**
 * File previews in a sandbox's hidden workspace (`sandbox-<id>`): a chat runs
 * inside one of the sandbox's repo checkouts, so a repo-relative path it wrote
 * resolves under that checkout, not under the sandbox root.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { DocumentCollection } from '../../src/server/storage/document-collection';
import { createFilePreviewOps } from '../../src/server/tasks/file-preview-ops';

describe('sandbox file previews', () => {
    let tmp: string;
    let store: SqliteProcessStore;

    beforeEach(async () => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-preview-')));
        const root = path.join(tmp, 'sb1');
        for (const repo of ['docs', 'shortcuts']) {fs.mkdirSync(path.join(root, repo, 'packages', 'a'), { recursive: true });}
        fs.writeFileSync(path.join(root, 'shortcuts', 'packages', 'a', 'Row.tsx'), 'export const Row = 1;\n');
        fs.writeFileSync(path.join(root, 'top.md'), '# top\n');
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        await store.registerWorkspace({ id: 'sandbox-sb1', name: 'Sandbox', rootPath: root, virtual: true } as never);
        new DocumentCollection(store.getDatabase(), 'sandboxes').put('_server', 'sb1', {
            id: 'sb1', title: 'Sandbox', status: 'ready', workspaceId: 'sandbox-sb1', rootPath: root, branch: 'main',
            repos: [
                { url: 'https://example.com/docs.git', name: 'docs', path: path.join(root, 'docs'), readOnly: true },
                { url: 'https://example.com/shortcuts.git', name: 'shortcuts', path: path.join(root, 'shortcuts'), readOnly: false },
            ],
            createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
        });
    });

    afterEach(() => {
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('reads a repo-relative path from the checkout that has it', async () => {
        const ops = createFilePreviewOps(store, path.join(tmp, 'data'));
        const r = await ops.preview('sandbox-sb1', 'packages/a/Row.tsx', 0) as { type: string; path: string; resolvedWorkspaceId: string; content?: string };
        expect(r.path).toBe(path.join(tmp, 'sb1', 'shortcuts', 'packages', 'a', 'Row.tsx'));
        expect(r.resolvedWorkspaceId).toBe('sandbox-sb1');
        expect(JSON.stringify(r)).toContain('export const Row = 1;');
    });

    it('still reads a path relative to the sandbox root', async () => {
        const ops = createFilePreviewOps(store, path.join(tmp, 'data'));
        const r = await ops.preview('sandbox-sb1', 'top.md', 0) as { path: string };
        expect(r.path).toBe(path.join(tmp, 'sb1', 'top.md'));
    });

    it('does not escape a checkout through ..', async () => {
        const ops = createFilePreviewOps(store, path.join(tmp, 'data'));
        await expect(ops.preview('sandbox-sb1', '../../../etc/passwd', 0)).rejects.toMatchObject({ status: 403 });
    });
});
