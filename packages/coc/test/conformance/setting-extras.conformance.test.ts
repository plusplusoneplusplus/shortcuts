/**
 * SettingService repo instructions, integration credentials and browser
 * approved sites. Instructions are written to a scratch repo this test adds;
 * credential and site writes only run on isolated targets.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { ProjectService, SettingService } from '@plusplusoneplusplus/coc-api';
import { conformanceTargets, type ConformanceTarget } from './targets';
import { expectCode, uniqueLabel } from './helpers';

describe.each(conformanceTargets())('Repo instructions, credentials and browser sites ($name)', (factory) => {
    let t: ConformanceTarget;
    let dir: string;
    let repoId: string;
    beforeAll(async () => {
        t = await factory.start();
        dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-instructions-')));
        repoId = (await t.client(ProjectService).createRepo({ rootPath: dir, name: uniqueLabel('instructions') })).repo!.id;
    });
    afterAll(async () => {
        await t?.client(ProjectService).deleteRepo({ id: repoId }).catch(() => undefined);
        await t?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('writes and deletes instructions per mode', async () => {
        const settings = t.client(SettingService);
        expect((await settings.getRepoInstructions({ repoId })).instructions?.base).toBeUndefined();
        const written = await settings.updateRepoInstructions({ repoId, instructions: { base: 'Be brief.' }, updateMask: { paths: ['base', 'ask'] } });
        expect(written.instructions?.base).toBe('Be brief.');
        expect(written.instructions?.ask).toBeUndefined();
        const cleared = await settings.updateRepoInstructions({ repoId, updateMask: { paths: ['base'] } });
        expect(cleared.instructions?.base).toBeUndefined();
    });

    it('validates instruction requests', async () => {
        const settings = t.client(SettingService);
        await expectCode(settings.getRepoInstructions({ repoId: '' }), Code.InvalidArgument);
        await expectCode(settings.getRepoInstructions({ repoId: 'repo-that-does-not-exist' }), Code.NotFound);
        await expectCode(settings.updateRepoInstructions({ repoId, updateMask: { paths: ['plan'] } }), Code.InvalidArgument);
        await expectCode(settings.updateRepoInstructions({ repoId }), Code.InvalidArgument);
    });

    it('validates credential and site writes before touching anything', async () => {
        const settings = t.client(SettingService);
        await expectCode(settings.updateIntegrationCredentials({}), Code.InvalidArgument);
        await expectCode(settings.updateIntegrationCredentials({ updateMask: { paths: ['tavily_api_key'] }, tavilyApiKey: ' ' }), Code.InvalidArgument);
        await expectCode(settings.createBrowserApprovedSite({ url: 'ftp://example.com' }), Code.InvalidArgument);
        await expectCode(settings.deleteBrowserApprovedSite({ site: 'not-listed.example.test' }), Code.NotFound);
    });

    it('saves credentials and sites on an isolated server', async () => {
        if (!t.isolated) {return;}
        const settings = t.client(SettingService);
        const saved = await settings.updateIntegrationCredentials({ updateMask: { paths: ['ado_org_url'] }, adoOrgUrl: 'https://dev.azure.com/org' });
        expect(saved.credentials).toMatchObject({ adoOrgUrl: 'https://dev.azure.com/org', hasTavilyApiKey: false });
        const added = await settings.createBrowserApprovedSite({ url: 'https://example.com/page' });
        expect(added).toMatchObject({ site: 'example.com', added: true });
        expect((await settings.listBrowserApprovedSites({})).sites).toContain('example.com');
        expect((await settings.deleteBrowserApprovedSite({ site: 'example.com' })).sites).not.toContain('example.com');
    });
});
