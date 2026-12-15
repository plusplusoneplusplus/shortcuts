import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { Code } from '@connectrpc/connect';
import {
    AutomationActionKind, AutomationRunStatus, AutomationSchema, AutomationService, AutomationSource, AutomationState,
    createCocClient, createCocTransport, decodeAutomationId, encodeAutomationId,
} from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';
import { createExecutionServer } from '../../src/server/index';

const PROJECT = 'group-app';
const REPO = 'ws-app';

function draft(name: string, cron = '0 9 * * *') {
    return create(AutomationSchema, {
        name,
        triggers: [{ kind: { case: 'cron', value: { expression: cron } } }],
        action: { kind: AutomationActionKind.PROMPT, prompt: `Run ${name}`, mode: 'autopilot' },
    });
}

describe('Connect RPC: AutomationService', () => {
    let dataDir: string;
    let server: ExecutionServer;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-rpc-automations-'));
        fs.mkdirSync(path.join(dataDir, 'repos', PROJECT), { recursive: true });
        fs.writeFileSync(path.join(dataDir, 'repos', PROJECT, 'group.json'), JSON.stringify({ name: 'App', members: [REPO] }));
        server = await createExecutionServer({ port: 0, host: 'localhost', store: new SqliteProcessStore({ dbPath: ':memory:' }), dataDir });
    });

    afterEach(async () => {
        await server.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const client = () => createCocClient(AutomationService, createCocTransport({ baseUrl: server.url }));

    it('round-trips automation ids', () => {
        expect(decodeAutomationId(encodeAutomationId('ws', 's1'))).toEqual({ workspaceId: 'ws', scheduleId: 's1' });
        expect(decodeAutomationId('junk')).toBeUndefined();
    });

    it('creates, gets and lists automations by project and repo scope', async () => {
        const own = (await client().createAutomation({ projectId: PROJECT, automation: draft('Digest') })).automation!;
        const repo = (await client().createAutomation({ repoId: REPO, automation: draft('Deps', '0 3 * * 1') })).automation!;
        expect(own).toMatchObject({ name: 'Digest', projectId: PROJECT, repoId: '', state: AutomationState.ACTIVE, source: AutomationSource.USER });
        expect(own.triggers[0].kind).toMatchObject({ case: 'cron', value: { expression: '0 9 * * *' } });
        expect(own.action).toMatchObject({ kind: AutomationActionKind.PROMPT, prompt: 'Run Digest' });
        expect(own.nextRunAt).toBeDefined();
        expect(repo).toMatchObject({ projectId: '', repoId: REPO });
        expect(decodeAutomationId(repo.id)).toMatchObject({ workspaceId: REPO });

        expect((await client().getAutomation({ id: own.id })).automation?.name).toBe('Digest');
        const all = await client().listAutomations({ projectId: PROJECT });
        expect(all.automations.map(a => a.name).sort()).toEqual(['Deps', 'Digest']);
        const projectOnly = await client().listAutomations({ projectId: PROJECT, projectOnly: true });
        expect(projectOnly.automations.map(a => a.name)).toEqual(['Digest']);
        const repoOnly = await client().listAutomations({ repoId: REPO });
        expect(repoOnly.automations.map(a => a.name)).toEqual(['Deps']);
    });

    it('rejects a bad scope, a bad cron and an unknown id', async () => {
        await expect(client().createAutomation({ automation: draft('X') })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().createAutomation({ projectId: PROJECT, repoId: REPO, automation: draft('X') })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().createAutomation({ repoId: REPO, automation: draft('X', 'not a cron') })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().getAutomation({ id: encodeAutomationId(REPO, 'missing') })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(client().getAutomation({ id: 'junk' })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('validates without saving, and refines only with validate_only (Unavailable without an AI service)', async () => {
        const checked = await client().createAutomation({ repoId: REPO, validateOnly: true, automation: draft('Dry') });
        expect(checked.automation?.name).toBe('Dry');
        expect((await client().listAutomations({ repoId: REPO })).automations.map(a => a.name)).not.toContain('Dry');
        await expect(client().createAutomation({ repoId: REPO, validateOnly: true, automation: draft('X', 'not a cron') })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().createAutomation({ repoId: REPO, refinePrompt: true, automation: draft('X') })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().createAutomation({ repoId: REPO, validateOnly: true, refinePrompt: true, automation: draft('X') })).rejects.toMatchObject({ code: Code.Unavailable });
    });

    it('updates only the masked fields and rejects unknown paths', async () => {
        const a = (await client().createAutomation({ repoId: REPO, automation: draft('Deps') })).automation!;
        const paused = await client().updateAutomation({
            automation: { ...a, name: 'Ignored', state: AutomationState.PAUSED }, updateMask: { paths: ['state'] },
        });
        expect(paused.automation).toMatchObject({ name: 'Deps', state: AutomationState.PAUSED });
        const renamed = await client().updateAutomation({
            automation: { ...a, name: 'Deps weekly', onFailureStop: true }, updateMask: { paths: ['name', 'on_failure_stop'] },
        });
        expect(renamed.automation).toMatchObject({ name: 'Deps weekly', onFailureStop: true, state: AutomationState.PAUSED });
        await expect(client().updateAutomation({ automation: a, updateMask: { paths: ['source'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('runs an automation now, lists its runs and deletes it', async () => {
        const a = (await client().createAutomation({ repoId: REPO, automation: draft('Deps') })).automation!;
        const ran = await client().runAutomation({ id: a.id, text: 'extra context' });
        expect(ran.run).toBeDefined();
        expect([AutomationRunStatus.RUNNING, AutomationRunStatus.SUCCEEDED, AutomationRunStatus.FAILED]).toContain(ran.run!.status);
        const { runs } = await client().listAutomationRuns({ id: a.id });
        expect(runs.length).toBeGreaterThanOrEqual(1);
        expect(runs[0].taskId).not.toBe('');
        await client().deleteAutomation({ id: a.id });
        await expect(client().getAutomation({ id: a.id })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(client().runAutomation({ id: a.id })).rejects.toMatchObject({ code: Code.NotFound });
    });
});
