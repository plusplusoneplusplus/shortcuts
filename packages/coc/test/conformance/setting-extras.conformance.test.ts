/**
 * SettingService typed keys: repo instructions, integration credentials and
 * browser approved sites. Instructions are written to a scratch repo this test adds;
 * credential and site writes only run on isolated targets.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { fromJson, toJson, type JsonValue } from '@bufbuild/protobuf';
import { ValueSchema, type Value } from '@bufbuild/protobuf/wkt';
import { ProjectService, SettingScopeKind, SettingService } from '@plusplusoneplusplus/coc-api';
import { conformanceTargets, type ConformanceTarget } from './targets';
import { expectCode, uniqueLabel, itUnlessGap } from './helpers';

describe.each(conformanceTargets())('Repo instructions, credentials and browser sites ($name)', (factory) => {
    let t: ConformanceTarget;
    let dir: string;
    let repoId: string;
    beforeAll(async () => {
        t = await factory.start();
        dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-instructions-')));
        const name = uniqueLabel('instructions');
        repoId = t.addRepo ? (await t.addRepo(dir, name)).id : (await t.client(ProjectService).createRepo({ rootPath: dir, name })).repo!.id;
    });
    afterAll(async () => {
        await t?.client(ProjectService).deleteRepo({ id: repoId }).catch(() => undefined);
        await t?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const v = (json: JsonValue) => fromJson(ValueSchema, json);
    const json = (values: Record<string, Value>) => Object.fromEntries(Object.entries(values).map(([k, x]) => [k, toJson(ValueSchema, x)]));
    const server = { kind: SettingScopeKind.SERVER };

    itUnlessGap(factory, 'settings')('writes and deletes instructions per mode', async () => {
        const settings = t.client(SettingService);
        const ws = { kind: SettingScopeKind.WORKSPACE, id: repoId };
        expect(json((await settings.getSettings({ scope: ws, keys: ['instructions.base'] })).values)).toEqual({});
        const written = await settings.updateSettings({ scope: ws, values: { 'instructions.base': v('Be brief.') }, removeKeys: ['instructions.ask'] });
        expect(json(written.values)['instructions.base']).toBe('Be brief.');
        expect(written.values['instructions.ask']).toBeUndefined();
        const cleared = await settings.updateSettings({ scope: ws, removeKeys: ['instructions.base'] });
        expect(cleared.values['instructions.base']).toBeUndefined();
    });

    itUnlessGap(factory, 'settings')('validates instruction requests', async () => {
        const settings = t.client(SettingService);
        await expectCode(settings.getSettings({ scope: { kind: SettingScopeKind.WORKSPACE }, keys: ['instructions.base'] }), Code.InvalidArgument);
        await expectCode(settings.getSettings({ scope: { kind: SettingScopeKind.WORKSPACE, id: 'repo-that-does-not-exist' }, keys: ['instructions.base'] }), Code.NotFound);
        await expectCode(settings.updateSettings({ scope: { kind: SettingScopeKind.WORKSPACE, id: repoId }, values: { 'instructions.base': v(1) } }), Code.InvalidArgument);
    });

    itUnlessGap(factory, 'settings')('validates credential and site writes before touching anything', async () => {
        const settings = t.client(SettingService);
        await expectCode(settings.updateSettings({ scope: server, values: { 'integrations.tavilyApiKey': v(' ') } }), Code.InvalidArgument);
        await expectCode(settings.updateSettings({ scope: server, values: { 'integrations.hasTavilyApiKey': v(true) } }), Code.InvalidArgument);
        await expectCode(settings.updateSettings({ scope: server, values: { 'browser.approvedSites': v(['ftp://example.com']) } }), Code.InvalidArgument);
    });

    itUnlessGap(factory, 'settings')('saves credentials and sites on an isolated server', async () => {
        if (!t.isolated) {return;}
        const settings = t.client(SettingService);
        const saved = await settings.updateSettings({ scope: server, values: { 'integrations.adoOrgUrl': v('https://dev.azure.com/org') } });
        expect(json(saved.values)['integrations.adoOrgUrl']).toBe('https://dev.azure.com/org');
        expect(json((await settings.getSettings({ scope: server, keys: ['integrations.hasTavilyApiKey'] })).values)).toEqual({ 'integrations.hasTavilyApiKey': false });
        const sites = async () => json((await settings.getSettings({ scope: server, keys: ['browser.approvedSites'] })).values)['browser.approvedSites'] as string[];
        const before = await sites();
        const added = await settings.updateSettings({ scope: server, values: { 'browser.approvedSites': v([...before, 'https://example.com/page']) } });
        expect(json(added.values)['browser.approvedSites']).toContain('example.com');
        await settings.updateSettings({ scope: server, values: { 'browser.approvedSites': v(before) } });
        expect(await sites()).not.toContain('example.com');
    });
});
