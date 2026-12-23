import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EnvironmentStore } from '../../src/server/environments/environment-store';
import type { ProjectServiceDeps } from '../../src/server/rpc/project-service';
import { projectFrontRegistration, type ProjectFrontDeps } from '../../src/server/workspaces/front-projects';

describe('project changes made by coc-server', () => {
    let dataDir: string;
    beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-projects-')); });
    afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

    it('run the hooks a change here runs', async () => {
        const calls: unknown[] = [];
        const workspace = { id: 'group-a', name: 'A', rootPath: '/a' };
        const events = projectFrontRegistration({
            dataDir,
            store: { getWorkspaces: async () => [workspace] },
            onProjectCreated: async ws => { await Promise.resolve(); calls.push(['created', ws]); },
            onProjectChanged: (id, action) => { calls.push([action, id]); },
            onThreadPinsChanged: id => { calls.push(['pins', id]); },
            onProjectsReordered: () => { calls.push(['order']); },
        } as unknown as ProjectFrontDeps).events!;
        await events['project-changed'].handle({ projectId: 'group-a', action: 'added' });
        await events['project-changed'].handle({ projectId: 'group-b', action: 'removed' });
        await events['project-pins-changed'].handle({ projectId: 'group-a' });
        await events['project-order-changed'].handle({});
        expect(calls).toEqual([['created', workspace], ['added', 'group-a'], ['removed', 'group-b'], ['pins', 'group-a'], ['order']]);
        await expect(events['project-changed'].handle({ projectId: 'group-b', action: 'added' })).rejects.toThrow('not registered');
    });

    it('are checked against the live settings, servers and saved environments', async () => {
        const exclusiveWriter = vi.fn(() => true);
        const rules = projectFrontRegistration({ dataDir, exclusiveWriter, remoteServers: { list: () => [{ id: 'mac' }] } as unknown as ProjectServiceDeps['remoteServers'] }).queries!['project-rules'];
        const { id } = await new EnvironmentStore(dataDir).create({ name: 'Dev' });
        expect(await rules({ environmentId: id })).toEqual({ exclusiveWriter: true, serverIds: ['mac'], environmentKnown: true });
        exclusiveWriter.mockReturnValue(false);
        expect(await rules({ environmentId: 'env_0123456789ab' })).toEqual({ exclusiveWriter: false, serverIds: ['mac'], environmentKnown: false });
        expect(await rules({ environmentId: '' })).toMatchObject({ environmentKnown: true });
        expect(await rules({})).toBeUndefined();
    });
});
