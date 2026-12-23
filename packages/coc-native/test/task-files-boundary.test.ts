/**
 * Contract tests for the task files boundary: that the wrapper marshals
 * trees, items and previews and turns refusals into `TaskOpError`,
 * `TaskConflictError` and `FilePreviewError`. `rust/core/tests/task_files.rs`
 * replays the recorded behaviour.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    FilePreviewError, TaskConflictError, TaskFiles, TaskOpError, WorkspacePreviews, type TaskRepoRequest,
} from '../src';

let base: string;
let repo: TaskRepoRequest;
let tasks: string;

const put = (file: string, text: string | Buffer) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
};

beforeEach(() => {
    base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'task-files-')));
    repo = { dataDir: path.join(base, 'data'), workspaceId: 'ws', rootPath: path.join(base, 'repo'), trustedDirs: [] };
    tasks = path.join(base, 'data', 'repos', 'ws', 'tasks');
    put(path.join(tasks, 'one.md'), '---\nstatus: pending\n---\n');
    fs.mkdirSync(repo.rootPath);
});

afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

const failure = (work: Promise<unknown>) => work.then(() => { throw new Error('did not fail'); }, err => err);

describe('TaskFiles', () => {
    it('scans every task folder with its root on folders and documents', async () => {
        const extra = path.join(repo.rootPath, 'plans');
        put(path.join(extra, 'two.md'), '# two');
        const files = new TaskFiles(repo);
        await files.saveFolderPaths(['plans']);
        const tree = await files.tree(text => (text === 'status: pending' ? 'pending' : undefined));
        expect(tree).toMatchObject({ name: 'Tasks', folderPath: '', tasks: [] });
        expect(tree).not.toHaveProperty('taskRootPath');
        expect(tree.children.map(c => [c.name, c.taskRootPath])).toEqual([[path.join('ws', 'tasks'), tasks], [path.join('repo', 'plans'), extra]]);
        expect(tree.children[0].singleDocuments).toEqual([expect.objectContaining({
            fileName: 'one.md', status: 'pending', taskRootPath: tasks, modifiedTime: expect.any(Date),
        })]);
        expect(await files.rootPath(extra)).toBe(extra);
        expect(await files.settings()).toEqual({ folderPaths: ['plans'], hasDefaultFolderPaths: false, taskRootPath: tasks });
    });

    it('writes, and hands back the file when it changed', async () => {
        const files = new TaskFiles(repo);
        const { mtime } = await files.read('one.md', '');
        const written = await files.write('one.md', 'mine', mtime, '');
        expect(written).toEqual({ mtime: fs.statSync(path.join(tasks, 'one.md')).mtimeMs });
        const conflict = await failure(files.write('one.md', 'late', written.mtime - 5000, ''));
        expect(conflict).toBeInstanceOf(TaskConflictError);
        expect(conflict).toMatchObject({ statusCode: 409, currentMtime: written.mtime, currentContent: 'mine' });
    });

    it('creates, renames, moves, archives and removes', async () => {
        const files = new TaskFiles(repo);
        const other = { ...repo, workspaceId: 'other' };
        expect(await files.createFolder('', 'feature')).toEqual({ path: 'feature', name: 'feature' });
        expect(await files.createTask('feature', 'x', 'plan')).toEqual({ path: path.join('feature', 'x.plan.md'), name: 'x' });
        expect(await files.rename('one.md', 'uno')).toEqual({ path: 'uno.md', name: 'uno' });
        await files.setStatus('uno.md', 'done');
        expect(await files.archive('uno.md', true, '')).toBe('archive/uno.md');
        expect(await files.move('feature', '', other)).toEqual({ path: 'feature', name: 'feature' });
        await new TaskFiles(other).remove('feature', '');
        expect(fs.readdirSync(path.join(base, 'data', 'repos', 'other', 'tasks'))).toEqual([]);
        expect(fs.readFileSync(path.join(tasks, 'archive', 'uno.md'), 'utf8')).toBe('---\nstatus: done\n---\n');
    });

    it('refuses with a status', async () => {
        const refused = await failure(new TaskFiles(repo).read('../../../../secret.md', ''));
        expect(refused).toBeInstanceOf(TaskOpError);
        expect(refused).toMatchObject({ statusCode: 403, message: 'Access denied: path is outside tasks folder' });
        expect(await failure(new TaskFiles(repo).read('secret.md', base))).toMatchObject({ statusCode: 403 });
    });
});

describe('WorkspacePreviews', () => {
    const previews = () => new WorkspacePreviews({ ...repo, isProject: false, members: [], checkouts: [] });
    const at = (file: string) => path.join(repo.rootPath, file);

    it('previews text, images and folders', async () => {
        put(at('a.ts'), 'one\ntwo\n');
        put(at('p.png'), Buffer.from([1, 0, 255]));
        const mtime = fs.statSync(at('a.ts')).mtimeMs;
        const file = { type: 'file', path: at('a.ts'), resolvedWorkspaceId: 'ws', name: 'a.ts', totalLines: 2, language: 'ts', mtime };
        expect(await previews().preview('a.ts', 1)).toEqual({ ...file, lines: ['one'], truncated: true });
        expect(await previews().preview('a.ts', 0)).toEqual({ ...file, lines: ['one', 'two'], truncated: false, content: 'one\ntwo\n' });
        expect(await previews().preview('p.png')).toEqual({
            type: 'image', path: at('p.png'), resolvedWorkspaceId: 'ws', name: 'p.png', mimeType: 'image/png', size: 3, data: Buffer.from([1, 0, 255]),
        });
        expect(await previews().preview('.')).toMatchObject({
            type: 'directory', entries: [{ name: 'a.ts', isDirectory: false }, { name: 'p.png', isDirectory: false }], totalEntries: 2, truncated: false,
        });
        expect(await previews().resolve('a.ts')).toEqual({ type: 'file', path: at('a.ts'), resolvedWorkspaceId: 'ws', fileName: 'a.ts', size: 8 });
        expect(await previews().target('a.ts')).toEqual({ resolvedPath: at('a.ts'), realPath: at('a.ts'), resolvedWorkspaceId: 'ws' });
    });

    it('finds an embeddable HTML file by path or file URL', async () => {
        put(at('p a.html'), '<p>');
        expect(await previews().html('p a.html')).toBe(at('p a.html'));
        expect(await previews().html(pathToFileURL(at('p a.html')).href)).toBe(at('p a.html'));
        expect(await failure(previews().html('file://%zz/x.html'))).toMatchObject({ status: 400, message: 'Invalid path' });
    });

    it('refuses with a status', async () => {
        const refused = await failure(previews().preview('../x'));
        expect(refused).toBeInstanceOf(FilePreviewError);
        expect(refused).toMatchObject({ status: 403, message: 'Access denied: path is outside workspace' });
    });
});
