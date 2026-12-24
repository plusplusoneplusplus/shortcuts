/**
 * Where a queued chat task goes: each scenario of
 * `fixtures/messaging-admission/placement.json` runs through the router's own
 * `enqueueAdmitted` here, and through coc-server's `queue_place` in
 * coc-native's `rust/server/tests/messaging_admission.rs`, so the two place
 * tasks alike. Also the queries coc-server asks for it (`queue-workspace`,
 * `queue-add` with a `root`).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { RepoQueueRegistry, TaskQueueManager, type CreateTaskInput, type ProcessStore } from '@plusplusoneplusplus/forge';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMockSDKService } from '../../helpers/mock-sdk-service';
import { createMockProcessStore } from '../../helpers/mock-process-store';

const sdkMocks = createMockSDKService();
vi.mock('../../../src/agents', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../src/agents')>();
    return { ...actual, sdkServiceRegistry: { getOrThrow: () => sdkMocks.service } };
});

import { MultiRepoQueueRouter } from '../../../src/server/queue/multi-repo-queue-router';
import { createFrontQueue } from '../../../src/server/queue/front-queue';
import type { QueueLink } from '../../../src/server/queue/queue-link';
import { createQueueEnqueueOps } from '../../../src/server/routes/queue-enqueue';
import type { QueueRouteContext } from '../../../src/server/routes/queue-shared';

interface Scenario {
    name: string;
    dirs?: string[];
    sandbox?: { id: string; workspaceId: string; rootPath: string } | { refused: string } | null;
    workspaces?: { id: string; rootPath: string }[];
    chat?: { id: string; workspaceId: string; workingDirectory?: string };
    task: CreateTaskInput;
    expect: { root: string; repoId: string; payload: Record<string, unknown> } | { refused: string };
}

const file = path.join(__dirname, '../../fixtures/messaging-admission/placement.json');
const { scenarios } = JSON.parse(fs.readFileSync(file, 'utf8')) as { scenarios: Scenario[] };

const temps: string[] = [];
afterEach(() => {
    for (const dir of temps.splice(0)) {fs.rmSync(dir, { recursive: true, force: true });}
});

/** The scenario's values with its folders filled in, in this system's separators. */
function filled<T>(value: T, tmp: string): T {
    return JSON.parse(JSON.stringify(value), (_key, item: unknown) => {
        if (typeof item !== 'string' || !/\{tmp\}|\{cwd\}/.test(item)) {return item;}
        const text = item.replace('{tmp}', tmp).replace('{cwd}', process.cwd());
        return path.sep === '/' ? text : text.replace(/\//g, path.sep);
    }) as T;
}

async function place(scenario: Scenario): Promise<Scenario['expect']> {
    const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-placement-')));
    temps.push(tmp);
    for (const dir of scenario.dirs ?? []) {fs.mkdirSync(path.join(tmp, dir), { recursive: true });}
    const filledScenario = filled(scenario, tmp);
    const store = createMockProcessStore();
    const { chat } = filledScenario;
    const owner = chat && { id: chat.id, ...(chat.workingDirectory ? { workingDirectory: chat.workingDirectory } : {}), metadata: { workspaceId: chat.workspaceId } };
    (store as any).getProcess = vi.fn(async (id: string) => (owner?.id === id ? owner : undefined));
    (store as any).getProcessInfo = vi.fn(async (id: string) => (owner?.id === id ? owner : undefined));
    (store as any).getWorkspaces = vi.fn(async () => filledScenario.workspaces ?? []);
    const router = new MultiRepoQueueRouter(new RepoQueueRegistry(), store, { autoStart: false, aiService: sdkMocks.service as any });
    const prepare = vi.fn(async (workspaceId: string | undefined) => {
        if (!workspaceId?.startsWith('sandbox-')) {return undefined;}
        const sandbox = filledScenario.sandbox;
        if (sandbox === undefined) {throw new Error('the scenario never asks the preparer');}
        if (sandbox && 'refused' in sandbox) {throw new Error(sandbox.refused);}
        return sandbox ? { ...sandbox, title: 'S', status: 'ready', repos: [] } as never : undefined;
    });
    router.setChatWorkspacePreparer(prepare);
    const task = filledScenario.task;
    try {
        await router.enqueueAdmitted(task);
    } catch (error) {
        return { refused: (error as Error).message };
    }
    const [root] = [...router.registry.getAllQueues()].find(([, manager]) => manager.getTask(task.id!))!;
    const queued = router.getTask(task.id!)!;
    return filled({ root: path.resolve(root), repoId: queued.repoId!, payload: { ...queued.payload } }, tmp);
}

describe('where the router puts a chat task', () => {
    it.each(scenarios.map(scenario => [scenario.name, scenario] as const))('%s', async (_name, scenario) => {
        const got = await place(scenario);
        const tmp = temps[temps.length - 1];
        expect(JSON.parse(JSON.stringify(got))).toEqual(filled(scenario.expect, tmp));
    });
});

describe('the queries coc-server asks before it queues a task', () => {
    const link = { stored: async () => undefined } as unknown as QueueLink;

    function frontWith(bridge: Partial<MultiRepoQueueRouter>, add = vi.fn(async () => 't1')) {
        const ctx = { bridge, store: undefined, state: {} } as unknown as QueueRouteContext;
        return { queue: createFrontQueue(ctx, { cancel: vi.fn(), add } as never), add };
    }

    it('prepares a workspace as the router does and names the working directory', async () => {
        const prepareChatWorkspace = vi.fn(async (id: string | undefined) => id === 'sandbox-s1'
            ? { id: 's1', workspaceId: 'sandbox-s1', rootPath: '/sandboxes/s1', title: 'S' } as never : undefined);
        const { queue } = frontWith({ prepareChatWorkspace });
        expect(await queue.workspace({ workspaceId: 'sandbox-s1' })).toEqual({
            cwd: process.cwd(), sandbox: { id: 's1', workspaceId: 'sandbox-s1', rootPath: '/sandboxes/s1' },
        });
        expect(await queue.workspace({ workspaceId: null })).toEqual({ cwd: process.cwd(), sandbox: null });
        expect(prepareChatWorkspace.mock.calls).toEqual([['sandbox-s1'], [undefined]]);
    });

    it("answers the preparer's refusal word for word", async () => {
        const { queue } = frontWith({ prepareChatWorkspace: async () => { throw new Error('closed'); } });
        expect(await queue.workspace({ workspaceId: 'sandbox-s1' })).toEqual({ refused: 'closed' });
    });

    it('queues a task in the root it is given, or finds one as before', async () => {
        const { queue, add } = frontWith({});
        expect(await queue.add(link, { task: '{"id":"t1"}', root: '/sandboxes/s1' })).toEqual({ id: 't1' });
        expect(await queue.add(link, { task: '{"id":"t2"}' })).toEqual({ id: 't1' });
        expect(add.mock.calls).toEqual([[{ id: 't1' }, '/sandboxes/s1'], [{ id: 't2' }, undefined]]);
        expect(await queue.add(link, { task: '{"id":"t3"}', root: 5 })).toBeUndefined();
    });

    it('a given root is the queue, not the folder the payload names', async () => {
        const manager = new TaskQueueManager();
        const bridge = {
            getOrCreateBridge: vi.fn(), getRepoIdForPath: vi.fn(() => 'repo'),
            registry: { getQueueForRepo: vi.fn(() => manager) }, findManagerForTask: () => manager,
        };
        const store = { getWorkspaces: vi.fn(async () => []) } as unknown as ProcessStore;
        const ops = createQueueEnqueueOps({ bridge, store: undefined, state: {}, globalWorkspaceRootPath: '/global' } as unknown as QueueRouteContext);
        await ops.add({ type: 'custom', priority: 'normal', payload: { workingDirectory: '/sandboxes/s1/repo' }, config: {} } as unknown as CreateTaskInput, '/sandboxes/s1');
        await ops.add({ type: 'custom', priority: 'normal', payload: {}, config: {} } as unknown as CreateTaskInput);
        expect(bridge.registry.getQueueForRepo.mock.calls).toEqual([['/sandboxes/s1'], ['/global']]);
        expect(store.getWorkspaces).not.toHaveBeenCalled();
    });
});
