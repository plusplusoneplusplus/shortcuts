/**
 * ProjectService repo registration: CreateRepo / ListRepos / DeleteRepo.
 * Every check makes its own temp folder and forgets it again, so it also
 * runs against a shared server.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { ProjectService } from '@plusplusoneplusplus/coc-api';
import { conformanceTargets, type ConformanceTarget } from './targets';
import { expectCode, uniqueLabel } from './helpers';

describe.each(conformanceTargets())('ProjectService repos ($name)', (factory) => {
    let t: ConformanceTarget;
    let dir: string;
    beforeAll(async () => {
        t = await factory.start();
        dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-repo-')));
    });
    afterAll(async () => {
        await t?.close();
        if (dir) {fs.rmSync(dir, { recursive: true, force: true });}
    });

    const client = () => t.client(ProjectService);

    it('creates a repo for a folder, lists it, answers it again for the same folder, and deletes it', async () => {
        const name = uniqueLabel('conformance-repo');
        const { repo } = await client().createRepo({ rootPath: dir, name });
        expect(repo?.id).toBeTruthy();
        expect(repo?.name).toBe(name);
        expect(repo?.rootPath).toBe(dir);
        try {
            expect((await client().listRepos({})).repos.map(r => r.id)).toContain(repo!.id);
            expect((await client().createRepo({ rootPath: dir, name })).repo?.id).toBe(repo!.id);
        } finally {
            await client().deleteRepo({ id: repo!.id });
        }
        expect((await client().listRepos({})).repos.map(r => r.id)).not.toContain(repo!.id);
        await expectCode(client().deleteRepo({ id: repo!.id }), Code.NotFound);
    });

    it('names the repo after its folder when no name is given', async () => {
        const { repo } = await client().createRepo({ rootPath: dir });
        try {
            expect(repo?.name).toBe(path.basename(dir));
        } finally {
            await client().deleteRepo({ id: repo!.id });
        }
    });

    it('answers invalid_argument for a blank or relative root_path', async () => {
        await expectCode(client().createRepo({ rootPath: '  ' }), Code.InvalidArgument);
        await expectCode(client().createRepo({ rootPath: 'relative/folder' }), Code.InvalidArgument);
    });

    it('answers invalid_argument for an empty id and not_found for an unknown one', async () => {
        await expectCode(client().deleteRepo({ id: '' }), Code.InvalidArgument);
        await expectCode(client().deleteRepo({ id: 'no-such-repo' }), Code.NotFound);
    });
});
