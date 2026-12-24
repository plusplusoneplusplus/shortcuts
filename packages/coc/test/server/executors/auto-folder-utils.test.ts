import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, it, expect } from 'vitest';
import { isValidTaskFolder, resolveAutoFolderContext } from '../../../src/server/executors/auto-folder-utils';

describe('isValidTaskFolder', () => {
    it('returns true for a normal folder name', () => {
        expect(isValidTaskFolder('my-feature')).toBe(true);
    });

    it('returns false for any dot-prefixed hidden directory', () => {
        expect(isValidTaskFolder('.hidden')).toBe(false);
        expect(isValidTaskFolder('.github')).toBe(false);
        expect(isValidTaskFolder('.vscode')).toBe(false);
    });
});

describe('resolveAutoFolderContext', () => {
    const tempRoots: string[] = [];

    async function makeDataDir(): Promise<string> {
        const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'coc-auto-folder-'));
        tempRoots.push(dataDir);
        return dataDir;
    }

    afterEach(async () => {
        await Promise.all(tempRoots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
    });

    it('resolves ask mode to notes/Plans (same as plan mode) and creates the directory', async () => {
        const dataDir = await makeDataDir();
        const plansRoot = path.join(dataDir, 'repos', 'ws-test', 'notes', 'Plans');
        await fs.mkdir(path.join(plansRoot, 'feature-a'), { recursive: true });
        await fs.mkdir(path.join(plansRoot, '.hidden'), { recursive: true });
        await fs.writeFile(path.join(plansRoot, 'not-a-folder.md'), 'x');

        const context = await resolveAutoFolderContext({
            dataDir,
            workingDirectory: path.join(dataDir, 'repo'),
            workspaceId: 'ws-test',
            mode: 'ask',
            resolveWorkspaceIdForPath: async () => 'unused',
        });

        const stat = await fs.stat(plansRoot);
        expect(stat.isDirectory()).toBe(true);
        expect(context.tasksRoot).toBe(plansRoot);
        expect(context.existingFolders).toEqual(['feature-a']);
    });

    it('resolves plan mode to notes/Plans and creates the directory', async () => {
        const dataDir = await makeDataDir();
        const plansRoot = path.join(dataDir, 'repos', 'ws-plan', 'notes', 'Plans');

        const context = await resolveAutoFolderContext({
            dataDir,
            workingDirectory: path.join(dataDir, 'repo'),
            workspaceId: 'ws-plan',
            mode: 'plan',
            resolveWorkspaceIdForPath: async () => 'unused',
        });

        const stat = await fs.stat(plansRoot);
        expect(stat.isDirectory()).toBe(true);
        expect(context.tasksRoot).toBe(plansRoot);
        expect(context.existingFolders).toEqual([]);
    });

    it('resolves the workspace ID from the working directory when not provided', async () => {
        const dataDir = await makeDataDir();
        const plansRoot = path.join(dataDir, 'repos', 'ws-resolved', 'notes', 'Plans');

        const context = await resolveAutoFolderContext({
            dataDir,
            workingDirectory: path.join(dataDir, 'repo'),
            mode: 'ask',
            resolveWorkspaceIdForPath: async () => 'ws-resolved',
        });

        const stat = await fs.stat(plansRoot);
        expect(stat.isDirectory()).toBe(true);
        expect(context.tasksRoot).toBe(plansRoot);
    });

    it('routes non-ask modes to the tasks root, not notes/Plans', async () => {
        const dataDir = await makeDataDir();
        const tasksRoot = path.join(dataDir, 'repos', 'ws-other', 'tasks');
        await fs.mkdir(tasksRoot, { recursive: true });

        const context = await resolveAutoFolderContext({
            dataDir,
            workingDirectory: path.join(dataDir, 'repo'),
            workspaceId: 'ws-other',
            // mode omitted — defaults to autopilot-style task output.
            resolveWorkspaceIdForPath: async () => 'unused',
        });

        expect(context.tasksRoot).toBe(tasksRoot);
        // Ensure no notes/Plans directory was created
        const plansRoot = path.join(dataDir, 'repos', 'ws-other', 'notes', 'Plans');
        await expect(fs.stat(plansRoot)).rejects.toThrow();
    });
});

describe('resolveAutoFolderContext — workspace isolation', () => {
    const tempRoots: string[] = [];

    afterEach(async () => {
        await Promise.all(tempRoots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
    });

    async function makeDataDir(): Promise<string> {
        const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'coc-auto-folder-ws-'));
        tempRoots.push(dataDir);
        return dataDir;
    }

    it('keeps two workspaces’ folder listings disjoint', async () => {
        const dataDir = await makeDataDir();
        await fs.mkdir(path.join(dataDir, 'repos', 'ws-a', 'notes', 'Plans', 'alpha'), { recursive: true });
        await fs.mkdir(path.join(dataDir, 'repos', 'ws-b', 'notes', 'Plans', 'beta'), { recursive: true });

        const a = await resolveAutoFolderContext({
            dataDir,
            workingDirectory: path.join(dataDir, 'repo-a'),
            workspaceId: 'ws-a',
            mode: 'ask',
            resolveWorkspaceIdForPath: async () => 'unused',
        });
        const b = await resolveAutoFolderContext({
            dataDir,
            workingDirectory: path.join(dataDir, 'repo-b'),
            workspaceId: 'ws-b',
            mode: 'ask',
            resolveWorkspaceIdForPath: async () => 'unused',
        });

        expect(a.existingFolders).toEqual(['alpha']);
        expect(b.existingFolders).toEqual(['beta']);
        expect(a.tasksRoot).not.toBe(b.tasksRoot);
    });

    it('prefers an explicit workspace ID over the working-directory resolver', async () => {
        const dataDir = await makeDataDir();
        await fs.mkdir(path.join(dataDir, 'repos', 'ws-explicit', 'notes', 'Plans', 'chosen'), { recursive: true });
        await fs.mkdir(path.join(dataDir, 'repos', 'ws-resolver', 'notes', 'Plans', 'ignored'), { recursive: true });

        const context = await resolveAutoFolderContext({
            dataDir,
            workingDirectory: path.join(dataDir, 'repo'),
            workspaceId: 'ws-explicit',
            mode: 'ask',
            resolveWorkspaceIdForPath: async () => 'ws-resolver',
        });

        expect(context.tasksRoot).toBe(path.join(dataDir, 'repos', 'ws-explicit', 'notes', 'Plans'));
        expect(context.existingFolders).toEqual(['chosen']);
    });

    it('uses a repo group’s own Plans root, not a member’s', async () => {
        const dataDir = await makeDataDir();
        await fs.mkdir(path.join(dataDir, 'repos', 'group-1', 'notes', 'Plans', 'group-plan'), { recursive: true });
        await fs.mkdir(path.join(dataDir, 'repos', 'member-1', 'notes', 'Plans', 'member-plan'), { recursive: true });

        const context = await resolveAutoFolderContext({
            dataDir,
            workingDirectory: path.join(dataDir, 'member-checkout'),
            workspaceId: 'group-1',
            mode: 'ask',
            resolveWorkspaceIdForPath: async () => 'member-1',
        });

        expect(context.existingFolders).toEqual(['group-plan']);
    });

    it('handles a data directory whose path contains spaces', async () => {
        const base = await fs.mkdtemp(path.join(os.tmpdir(), 'coc-auto-folder-space-'));
        tempRoots.push(base);
        const dataDir = path.join(base, 'My Data Dir');
        await fs.mkdir(path.join(dataDir, 'repos', 'ws-space', 'notes', 'Plans', 'a folder'), { recursive: true });

        const context = await resolveAutoFolderContext({
            dataDir,
            workingDirectory: path.join(base, 'repo'),
            workspaceId: 'ws-space',
            mode: 'ask',
            resolveWorkspaceIdForPath: async () => 'unused',
        });

        expect(context.tasksRoot).toBe(path.join(dataDir, 'repos', 'ws-space', 'notes', 'Plans'));
        expect(context.existingFolders).toEqual(['a folder']);
    });
});
