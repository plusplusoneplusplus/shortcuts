import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EnvironmentError, EnvironmentStore, environmentRepoKey } from '@plusplusoneplusplus/coc-native';
import { createRepoGroup, readRepoGroup, updateRepoGroup, RepoGroupValidationError } from '../../../src/server/workspaces/repo-group-workspace';
import { resolveChatEnvironmentVariables } from '../../../src/server/environments/chat-environment';

describe('EnvironmentStore', () => {
    let dataDir: string;
    let store: EnvironmentStore;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-env-'));
        store = new EnvironmentStore(dataDir);
    });
    afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    it('creates, lists and reads an environment with repo setup and variables', async () => {
        const created = await store.create({
            name: 'Web',
            repos: { 'https://github.com/acme/app.git': { command: 'npm ci', copy: ['.env.local'] } },
            variables: { NODE_ENV: 'test' },
        });
        expect(created.id).toMatch(/^env_[0-9a-f]+$/);
        expect(await store.list()).toEqual([created]);
        expect(created.repos[environmentRepoKey('git@github.com:acme/app.git')]).toEqual({ command: 'npm ci', copy: ['.env.local'] });
        expect((await store.get(created.id))?.repos[environmentRepoKey('https://github.com/acme/app')]).toEqual({ command: 'npm ci', copy: ['.env.local'] });
    });

    it('keeps secret values out of environments.json, in a 0600 file, and lets secrets win', async () => {
        const created = await store.create({ name: 'Api', variables: { TOKEN: 'plain', A: '1' }, secrets: { TOKEN: 's3cret' } });
        expect(created.secretNames).toEqual(['TOKEN']);
        const plain = fs.readFileSync(path.join(dataDir, 'environments.json'), 'utf-8');
        expect(plain).not.toContain('s3cret');
        if (process.platform !== 'win32') {
            expect(fs.statSync(path.join(dataDir, 'environments-secrets.json')).mode & 0o777).toBe(0o600);
        }
        expect(await store.processEnv(created.id)).toEqual({ TOKEN: 's3cret', A: '1' });
    });

    it('applies partial updates where null removes an entry', async () => {
        const created = await store.create({ name: 'E', variables: { A: '1', B: '2' }, secrets: { S: 'x' }, repos: { 'github.com/acme/app': { command: 'make' } } });
        const updated = await store.update(created.id, { variables: { A: null, C: '3' }, secrets: { S: null }, repos: { 'github.com/acme/app': null } });
        expect(updated.variables).toEqual({ B: '2', C: '3' });
        expect(updated.secretNames).toEqual([]);
        expect(updated.repos).toEqual({});
        expect(await store.processEnv(created.id)).toEqual({ B: '2', C: '3' });
    });

    it('rejects bad names and values with a 400', async () => {
        await expect(store.create({ name: '' })).rejects.toMatchObject({ status: 400 });
        await expect(store.create({ name: 'x', variables: { '1BAD': 'v' } })).rejects.toBeInstanceOf(EnvironmentError);
        await expect(store.update('env_missing', { name: 'y' })).rejects.toMatchObject({ status: 404 });
    });

    it('fails on a damaged file instead of replacing it', async () => {
        const created = await store.create({ name: 'Kept', secrets: { S: 'x' } });
        const file = path.join(dataDir, 'environments-secrets.json');
        fs.writeFileSync(file, '{ damaged');
        await expect(store.update(created.id, { secrets: { T: 'y' } })).rejects.toThrow('is not valid JSON');
        await expect(store.processEnv(created.id)).rejects.toThrow('is not valid JSON');
        expect(fs.readFileSync(file, 'utf-8')).toBe('{ damaged');
    });

    it('keeps every change made at the same time', async () => {
        await Promise.all(Array.from({ length: 10 }, (_, n) => new EnvironmentStore(dataDir).create({ name: `E${n}` })));
        expect((await store.list()).map(record => record.name)).toEqual(Array.from({ length: 10 }, (_, n) => `E${n}`));
    });

    it('removes an environment and its secrets', async () => {
        const created = await store.create({ name: 'Gone', secrets: { S: 'x' } });
        expect(await store.remove(created.id)).toBe(true);
        expect(await store.get(created.id)).toBeUndefined();
        expect(await store.processEnv(created.id)).toBeUndefined();
        expect(fs.readFileSync(path.join(dataDir, 'environments-secrets.json'), 'utf-8')).not.toContain('x"');
    });
});

describe('project environmentId and chat environment', () => {
    let dataDir: string;

    beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-env-group-')); });
    afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    function fakeStore(): any {
        const workspaces: any[] = [];
        return {
            getWorkspaces: async () => workspaces,
            registerWorkspace: async (ws: any) => { workspaces.push(ws); },
            updateWorkspace: async () => undefined,
            getDatabase: () => { throw new Error('no database in this test'); },
        };
    }

    it('stores, clears and validates a project environment, and hands its variables to project chats', async () => {
        const store = fakeStore();
        const environments = new EnvironmentStore(dataDir);
        const env = await environments.create({ name: 'Proj', variables: { A: '1' }, secrets: { S: 'x' } });
        const group = await createRepoGroup(dataDir, store, { name: 'Proj', members: [] } as any);
        const groupId = (group as any).id ?? (await store.getWorkspaces())[0].id;

        await updateRepoGroup(dataDir, store, groupId, { environmentId: env.id });
        expect(readRepoGroup(dataDir, groupId)?.environmentId).toBe(env.id);
        expect(await resolveChatEnvironmentVariables(store, dataDir, groupId)).toEqual({ A: '1', S: 'x' });
        expect(await resolveChatEnvironmentVariables(store, dataDir, 'repo-elsewhere')).toBeUndefined();

        await expect(updateRepoGroup(dataDir, store, groupId, { environmentId: 'nope' })).rejects.toBeInstanceOf(RepoGroupValidationError);
        await updateRepoGroup(dataDir, store, groupId, { environmentId: null });
        expect(readRepoGroup(dataDir, groupId)?.environmentId).toBeUndefined();
        expect(await resolveChatEnvironmentVariables(store, dataDir, groupId)).toBeUndefined();
    });

    it('runs without variables when the project names a deleted environment', async () => {
        const store = fakeStore();
        const group = await createRepoGroup(dataDir, store, { name: 'P2', members: [] } as any);
        const groupId = (group as any).id ?? (await store.getWorkspaces())[0].id;
        await updateRepoGroup(dataDir, store, groupId, { environmentId: 'env_abcdef' });
        expect(await resolveChatEnvironmentVariables(store, dataDir, groupId)).toBeUndefined();
    });
});
