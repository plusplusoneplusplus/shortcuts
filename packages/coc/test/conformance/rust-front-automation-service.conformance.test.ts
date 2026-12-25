/**
 * `AutomationService` over schedules in coc-server through the client of the dashboard: scopes, field
 * masks, what a check refuses, and refining a prompt. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { Code } from '@connectrpc/connect';
import {
    AutomationActionKind, AutomationRunStatus, AutomationSchema, AutomationService, AutomationSource, AutomationState, AutomationTriggerSchema,
    createCocClient, createCocTransport, decodeAutomationId, encodeAutomationId, ProjectService,
} from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
let PROJECT = 'group-app';
let REPO = 'ws-app';

function draft(name: string, cron = '0 9 * * *') {
    return create(AutomationSchema, {
        name,
        triggers: [{ kind: { case: 'cron', value: { expression: cron } } }],
        action: { kind: AutomationActionKind.PROMPT, prompt: `Run ${name}`, mode: 'autopilot' },
    });
}

describe.skipIf(why !== undefined)(`Connect RPC: AutomationService${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let server: RustFront;
    // One server for all tests, each with a project and a repo of its own.
    let count = 0;

    const start = async () => { server = await startWithoutNode(dir, REPO); };
    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-rpc-automations-')));
        await start();
    }, 120_000);
    beforeEach(async () => {
        REPO = `ws-app${++count}`;
        const rootPath = path.join(dir, REPO);
        fs.mkdirSync(rootPath);
        const projects = createCocClient(ProjectService, createCocTransport({ baseUrl: server.url }));
        await projects.createRepo({ id: REPO, rootPath, name: 'App' });
        PROJECT = (await projects.createProject({ name: 'App', repoIds: [REPO] })).project!.id;
    });
    afterAll(async () => {
        await server?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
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

    it('validates without saving, and refines only with validate_only', async () => {
        const checked = await client().createAutomation({ repoId: REPO, validateOnly: true, automation: draft('Dry') });
        expect(checked.automation?.name).toBe('Dry');
        expect((await client().listAutomations({ repoId: REPO })).automations.map(a => a.name)).not.toContain('Dry');
        await expect(client().createAutomation({ repoId: REPO, validateOnly: true, automation: draft('X', 'not a cron') })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().createAutomation({ repoId: REPO, refinePrompt: true, automation: draft('X') })).rejects.toMatchObject({ code: Code.InvalidArgument });
        const refined = await client().createAutomation({ repoId: REPO, validateOnly: true, refinePrompt: true, refineHint: 'make it more specific', automation: draft('rough words') });
        expect(refined.rawPrompt).not.toBe('');
        expect(refined.automation?.action?.prompt).toBe(refined.rawPrompt.trim());
        const asked = fs.readFileSync(path.join(dir, 'cli.log'), 'utf8');
        expect(asked).toContain('Run rough words');
        expect(asked).toContain('make it more specific');
    });

    describe.each(['projectId', 'repoId'] as const)('schedule scope %s', key => {
        it.each(['once', 'interval', 'pullRequest'] as const)('rejects %s without changing saved schedules', async kind => {
            const scope = { [key]: key === 'projectId' ? PROJECT : REPO };
            const saved = (await client().createAutomation({ ...scope, automation: draft('Existing') })).automation!;
            const before = await client().getAutomation({ id: saved.id });
            const invalid = draft('Unsupported');
            invalid.triggers.push(create(AutomationTriggerSchema, { kind: { case: kind, value: {} } }));
            const error = { code: Code.InvalidArgument, rawMessage: expect.stringContaining(kind) };

            await expect(client().createAutomation({ ...scope, automation: invalid })).rejects.toMatchObject(error);
            await expect(client().createAutomation({ ...scope, validateOnly: true, automation: invalid })).rejects.toMatchObject(error);
            await expect(client().createAutomation({
                ...scope, validateOnly: true, refinePrompt: true, automation: invalid,
            })).rejects.toMatchObject(error);
            await expect(client().updateAutomation({
                automation: { ...saved, name: 'Must not change', state: AutomationState.PAUSED, triggers: invalid.triggers.slice(1) },
                updateMask: { paths: ['name', 'state', 'triggers'] },
            })).rejects.toMatchObject(error);

            expect(await client().getAutomation({ id: saved.id })).toEqual(before);
            const listed = await client().listAutomations(scope);
            expect(listed.automations.map(a => a.id)).toEqual([saved.id]);
        });
    });

    it('accepts cron with an echoed read-only api trigger', async () => {
        const saved = (await client().createAutomation({ repoId: REPO, automation: draft('API') })).automation!;
        await client().updateAutomation({
            automation: { ...saved, triggers: [...saved.triggers, create(AutomationTriggerSchema, { kind: { case: 'api', value: {} } })] },
            updateMask: { paths: ['api_token'] },
        });
        const echoed = (await client().getAutomation({ id: saved.id })).automation!;
        expect(echoed.triggers.map(t => t.kind.case)).toEqual(['cron', 'api']);

        const checked = await client().createAutomation({ repoId: REPO, validateOnly: true, automation: echoed });
        expect(checked.automation?.triggers).toEqual(echoed.triggers);
        const copied = (await client().createAutomation({ repoId: REPO, automation: echoed })).automation!;
        expect(copied.triggers.map(t => t.kind.case)).toEqual(['cron']);
        const updated = (await client().updateAutomation({
            automation: { ...echoed, name: 'Renamed' }, updateMask: { paths: ['name', 'triggers'] },
        })).automation!;
        expect(updated.name).toBe('Renamed');
        expect(updated.triggers).toEqual(echoed.triggers);
        expect(updated.nextRunAt).toBeDefined();
    });

    it('keeps empty trigger lists and trigger field masks working', async () => {
        const manual = draft('Manual');
        manual.triggers = [];
        await client().createAutomation({ repoId: REPO, validateOnly: true, automation: manual });
        const saved = (await client().createAutomation({ repoId: REPO, automation: manual })).automation!;
        expect(saved.triggers).toEqual([]);
        const cron = (await client().updateAutomation({
            automation: { ...saved, triggers: draft('Cron').triggers }, updateMask: { paths: ['triggers'] },
        })).automation!;
        const renamed = (await client().updateAutomation({
            automation: { ...cron, name: 'Renamed', triggers: [create(AutomationTriggerSchema, { kind: { case: 'once', value: {} } })] },
            updateMask: { paths: ['name'] },
        })).automation!;
        expect(renamed.triggers).toEqual(cron.triggers);
        const cleared = (await client().updateAutomation({
            automation: { ...renamed, triggers: [] }, updateMask: { paths: ['triggers'] },
        })).automation!;
        expect(cleared.triggers).toEqual([]);
        expect(cleared.nextRunAt).toBeUndefined();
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

    it('refuses a changed wrong cron as InvalidArgument and keeps an unchanged saved one renamable', async () => {
        const saved = (await client().createAutomation({ repoId: REPO, automation: draft('Deps') })).automation!;
        const wrong = { ...saved, triggers: draft('Deps', '0 25 * * *').triggers };
        await expect(client().updateAutomation({ automation: wrong, updateMask: { paths: ['triggers'] } }))
            .rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: expect.stringContaining('Hour must be 0 to 23') });
        expect((await client().getAutomation({ id: saved.id })).automation?.triggers).toEqual(saved.triggers);

        // A schedule saved before the strict check is read as it is, so a restart picks it up.
        await server.kill();
        const schedules = path.join(dir, 'data/repos', REPO, 'schedules');
        fs.mkdirSync(schedules, { recursive: true });
        fs.writeFileSync(path.join(schedules, 'sch_old.yaml'),
            'id: sch_old\nname: "Old"\ntarget: pipelines/test.yaml\ncron: "0 25 * * *"\nparams: {}\nonFailure: notify\nstatus: active\ncreatedAt: "2024-01-01T00:00:00.000Z"\n');
        await start();
        const old = encodeAutomationId(REPO, 'sch_old');
        const renamed = (await client().updateAutomation({
            automation: { ...(await client().getAutomation({ id: old })).automation!, name: 'Renamed old' },
            updateMask: { paths: ['name'] },
        })).automation!;
        expect(renamed.name).toBe('Renamed old');
        expect(renamed.triggers[0].kind).toMatchObject({ case: 'cron', value: { expression: '0 25 * * *' } });
        const same = await client().updateAutomation({
            automation: { ...renamed, state: AutomationState.PAUSED }, updateMask: { paths: ['name', 'state', 'triggers'] },
        });
        expect(same.automation?.state).toBe(AutomationState.PAUSED);
        await expect(client().updateAutomation({ automation: { ...renamed, triggers: draft('x', '61 * * * *').triggers }, updateMask: { paths: ['triggers'] } }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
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
