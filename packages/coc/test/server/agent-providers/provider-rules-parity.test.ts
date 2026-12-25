/**
 * Replays the quota pause, usage-limit retry, restart resume and model
 * settings rules over many inputs against the answers of the TypeScript that
 * coc-native replaced (`provider-rules-golden.json`). A deliberate rule change
 * re-records it with `RECORD_PROVIDER_RULES=1`.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { Code, ConnectError } from '@connectrpc/connect';
import { expect, it } from 'vitest';
import type { AIProcess, ProcessStore } from '@plusplusoneplusplus/forge';
import { QuotaPauseWatcher } from '../../../src/server/agent-providers/quota-pause-watcher';
import { RestartResumeService } from '../../../src/server/agent-providers/restart-resume';
import { UsageLimitRetryService } from '../../../src/server/agent-providers/usage-limit-retry';
import {
    checkAgentProvider, checkEffortTiers, checkEffortTiersOffered, cleanModelEfforts, providerModelSettings, updateProviderModelSettings,
} from '@plusplusoneplusplus/coc-native';
import { getDefaultEffortTiers, mergeEffortTiersWithDefaults } from '../../../src/agents';
import { queryProviderModel, type AgentProvidersRouteContext } from '../../../src/server/agent-providers/agent-providers-routes';

/* eslint-disable @typescript-eslint/no-explicit-any */

const GOLDEN = path.join(__dirname, 'provider-rules-golden.json');
const NOW = Date.parse('2026-12-11T12:00:00Z');
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;

/** Wakeup ids are random: name them by the order they appear in. */
function stable(value: unknown): unknown {
    const names = new Map<string, string>();
    return JSON.parse(JSON.stringify(value ?? null).replace(/(usage-retry|restart-resume)_([0-9a-f]{16})/g, (id, prefix) => {
        if (!names.has(id)) names.set(id, `${prefix}_#${names.size + 1}`);
        return names.get(id)!;
    }));
}

async function flush(): Promise<void> {
    for (let i = 0; i < 40; i++) await Promise.resolve();
}

function fakeStore(process: any, log: unknown[], turns?: unknown[]) {
    let current = process;
    return {
        getProcess: async () => current,
        getProcessInfo: async () => current,
        getAllProcesses: async () => [],
        getConversationTurns: async () => turns ?? [],
        updateProcess: async (_id: string, updates: Partial<AIProcess>) => {
            current = { ...current, ...updates };
            log.push(['metadata', updates.metadata]);
        },
    } as unknown as ProcessStore;
}

function fakeWakeups(log: unknown[], pending = true, status?: string) {
    return {
        enqueue: (opts: unknown) => { log.push(['enqueue', opts]); },
        cancel: (id: string) => { log.push(['cancel', id]); return pending; },
        status: () => status as any,
    };
}

function quotaType(remaining: number | undefined, extra: Record<string, unknown> = {}) {
    return {
        type: 'five_hour', isUnlimitedEntitlement: false, usedRequests: 90, entitlementRequests: 100,
        remainingPercentage: remaining, usageAllowedWithExhaustedQuota: false, overage: 0, ...extra,
    };
}

function quotaPause(): unknown[] {
    const quotas: any[] = [
        null,
        { providers: [], lastUpdated: null },
        ...[0, 0.05, 0.1, 0.5, undefined].flatMap(remaining => [
            undefined, at(2 * HOUR), at(-HOUR), '2026-12-12', 'soon',
        ].map(resetDate => ({ providers: [{ id: 'claude', quotaTypes: [quotaType(remaining, { resetDate })] }], lastUpdated: null }))),
        { providers: [{ id: 'claude', quotaTypes: [quotaType(0.05, { usageAllowedWithExhaustedQuota: true, resetDate: at(HOUR) })] }], lastUpdated: null },
        { providers: [{ id: 'codex', quotaTypes: [quotaType(0, { resetDate: at(HOUR) })] }, { id: 'copilot', quotaTypes: [quotaType(0.9)] }], lastUpdated: null },
    ];
    const states: any[] = [
        {},
        { globalPaused: true, globalPauseSource: 'quota', globalPausedUntil: 5, globalAutopilotPaused: true, globalAutopilotPauseSource: 'quota', globalAutopilotPausedUntil: 5 },
        { globalPaused: true, globalPauseSource: 'user', globalAutopilotPaused: true },
    ];
    const rules: any[] = ['autopilot', 'all'].flatMap(action => [true, false].map(respectOverage => ({ enabled: true, threshold: 0.1, action, respectOverage })));
    rules.push({ enabled: false, threshold: 0.1, action: 'all', respectOverage: true });
    const results: unknown[] = [];
    for (const quota of quotas) for (const initial of states) for (const rule of rules) for (const enabled of [undefined, ['copilot', 'claude']]) {
        const calls: unknown[] = [];
        const state = { ...initial };
        const queue = Object.fromEntries(['pause', 'resume', 'pauseAutopilot', 'resumeAutopilot'].map(name => [name, (...args: unknown[]) => { calls.push([name, ...args]); }]));
        new QuotaPauseWatcher({
            quotaCache: { getCached: () => quota } as any, bridge: { registry: { getAllQueues: () => new Map([['a', queue]]) } } as any,
            state, getRule: () => rule, enabledProviderIds: enabled ? () => enabled as any : undefined, now: () => NOW,
        }).evaluate();
        results.push({ state, calls });
    }
    return results;
}

async function usageLimit(): Promise<unknown[]> {
    const pending = (extra = {}) => ({ provider: 'claude', failedAt: at(-HOUR), firesAt: at(HOUR), resetSource: 'backoff', attempt: 3, wakeupId: 'usage-retry_old', ...extra });
    const states = [undefined, pending(), pending({ firesAt: at(-MIN) }), pending({ firesAt: at(5_000) }), pending({ firesAt: 'later' }), pending({ attempt: 12 }), pending({ failedAt: at(-MIN) })];
    const changes: any[] = [
        ...['running', 'queued', 'completed', 'cancelled', 'cancelling'].map(status => ({ status })),
        ...["You've hit your limit · resets 3pm", 'Copilot is rate limited. Retry after 30 seconds.', 'usage limit reached', 'Some other error', undefined]
            .map(error => ({ status: 'failed', error, endTime: new Date(NOW - MIN) })),
        { status: 'failed', error: 'usage limit reached' },
        { status: 'failed', error: 'usage limit reached', endTime: at(-MIN), metadata: { type: 'side-note' } },
        { status: 'failed', error: 'usage limit reached', endTime: 'never' },
        { status: 'failed', error: 'usage limit reached', endTime: at(-MIN), metadata: { provider: 'codex' }, activeProviderSession: { provider: 'claude', segmentId: 's', firstTurnIndex: 0 } },
    ];
    const quotas = [undefined, quotaType(0, { resetDate: at(2 * HOUR) }), quotaType(0, { resetDate: at(-HOUR) }), quotaType(0.4, { resetDate: at(HOUR) }), 'throws'];
    const results: unknown[] = [];
    for (const state of states) for (const change of changes) for (const quota of change.status === 'failed' ? quotas : [undefined]) for (const mode of ['on', 'off', 'no-wakeups']) {
        const log: unknown[] = [];
        const metadata = { ...(change.metadata ?? { type: 'chat', provider: 'claude', workspaceId: 'ws1' }), ...(state ? { usageLimitRetry: state } : {}) };
        const process = { id: 'p1', type: 'chat', promptPreview: '', startTime: new Date(NOW - HOUR), ...change, metadata };
        const service = new UsageLimitRetryService({
            store: fakeStore(process, log), getWakeups: () => mode === 'no-wakeups' ? undefined : fakeWakeups(log), isEnabled: () => mode !== 'off',
            getProviderQuota: async provider => {
                log.push(['quota', provider]);
                if (quota === 'throws') throw new Error('no quota');
                return quota ? { id: provider, quotaTypes: [quota] } as any : undefined;
            },
            now: () => NOW, random: () => 0.37,
        });
        service.onProcessChanged(process as any);
        await flush();
        results.push(stable(log));
    }
    return results;
}

async function restartResume(): Promise<unknown[]> {
    const plan = (extra = {}) => ({ interruptedAt: at(-HOUR), firesAt: at(HOUR), attempt: 1, wakeupId: 'restart-resume_old', ...extra });
    const states = [undefined, plan(), plan({ fired: true }), plan({ attempt: 2 }), plan({ attempt: 2, fired: true }), plan({ firesAt: at(5_000) }), plan({ firesAt: at(-MIN) }), plan({ firesAt: 'later' })];
    const chats: any[] = [
        { status: 'failed', sdkSessionId: 's', endTime: at(-MIN) },
        { status: 'failed', sdkSessionId: 's', endTime: new Date(NOW - 25 * HOUR) },
        { status: 'failed', sdkSessionId: 's', endTime: at(-25 * HOUR), turns: [{ timestamp: at(-24 * HOUR) }] },
        { status: 'failed', sdkSessionId: 's', startTime: 'never' },
        { status: 'failed', endTime: at(-MIN) },
        { status: 'failed', sdkSessionId: 's', endTime: at(-MIN), archived: true },
        { status: 'failed', sdkSessionId: 's', endTime: at(-MIN), metadata: { type: 'side-note' } },
        { status: 'failed', sdkSessionId: 's', endTime: at(-MIN), metadata: { workspaceId: 'ws1' } },
        ...['running', 'queued', 'completed', 'cancelled', 'cancelling'].map(status => ({ status, sdkSessionId: 's' })),
    ];
    const wakeups: Array<[boolean, string | undefined]> = [[true, 'pending'], [false, 'fired'], [false, 'cancelled'], [false, 'failed'], [false, undefined]];
    const results: unknown[] = [];
    for (const state of states) for (const chat of chats) for (const [pending, status] of wakeups) for (const action of ['schedule', 'change', 'disabled', 'resume', 'cancel']) {
        const log: unknown[] = [];
        const { turns, ...fields } = chat;
        const metadata = { ...(chat.metadata ?? { type: 'chat', provider: 'claude' }), ...(state ? { restartResume: state } : {}) };
        const process = { id: 'p1', type: 'chat', promptPreview: '', startTime: new Date(NOW - 30 * HOUR), ...fields, metadata };
        const service = new RestartResumeService({
            store: fakeStore(process, log, turns), getWakeups: () => fakeWakeups(log, pending, status), isEnabled: () => action !== 'disabled', now: () => NOW,
        });
        let answer: unknown;
        if (action === 'change') service.onProcessChanged(process as any);
        else if (action === 'resume') answer = await service.resumeNow('p1');
        else if (action === 'cancel') answer = await service.cancel('p1');
        else answer = await service.scheduleInterrupted(['p1', 'p1']);
        await flush();
        results.push(stable([answer ?? null, log]));
    }
    return results;
}

async function modelSettings(): Promise<unknown[]> {
    const configs: any[] = [
        undefined, {}, { theme: 'dark', models: { enabled: ['a'], reasoningEfforts: { a: 'low' } } },
        { models: { enabled: ['a'], providers: { copilot: {}, claude: { enabled: ['opus'], reasoningEfforts: { opus: 'high' }, effortTiers: { low: { model: 'haiku' } }, extra: 1 } }, other: true }, zed: 2 },
    ];
    const catalog = [
        { id: 'opus', name: 'Opus', capabilities: { supports: { reasoningEffort: true }, limits: {} }, supportedReasoningEfforts: ['low', 'high'] },
        { id: 'haiku', name: 'Haiku', capabilities: { supports: { reasoningEffort: false }, limits: {} } },
        { id: 'plain', name: 'Plain' },
    ];
    const tiers: any[] = [
        {}, { low: { model: 'opus', reasoningEffort: 'low' }, high: { model: 'plain', reasoningEffort: 'max' } }, { huge: { model: 'opus' } }, { low: { model: '' } },
        { low: null }, { medium: { model: 'opus', reasoningEffort: 'xhigh' } }, { medium: { model: 'haiku', reasoningEffort: 'low' } }, { medium: { model: 'gone' } }, { 'very-low': { model: 'haiku' } },
    ];
    const errors = [undefined, '', 'plain text', '{"message":"top"}', '{"error":{"message":"nested"},"message":"top"}', '{"error":{"message":"  "},"message":"top"}', '{"error":"text"}', '[]', 'null', '{"message":" "}'];
    const results: unknown[] = [];
    for (const provider of ['copilot', 'claude', 'freehand', 'nobody']) for (const config of configs) {
        const written: unknown[] = [];
        let queried: unknown;
        const make = (models: unknown[], error?: string): AgentProvidersRouteContext => {
            const service = {
                listModels: async () => models,
                sendMessage: async (options: unknown) => { queried = options; return { success: false, error }; },
            } as any;
            return {
                runtimeConfigService: { config: { claude: { enabled: true } } }, getCopilotSdkService: () => service, getClaudeSdkService: () => service,
                getFreehandSdkService: () => service,
            } as any;
        };
        const attempt = async (name: string, run: () => unknown) => {
            written.length = 0;
            queried = undefined;
            try { results.push(stable([name, await run(), [...written], queried])); }
            catch (error) {
                const { code, message } = error instanceof ConnectError ? error : new ConnectError((error as Error).message, Code.InvalidArgument);
                results.push(stable([name, { code, message }, [...written], queried]));
            }
        };
        const ctx = make(catalog);
        // As coc-server's ExtensionService puts the rules together (`agent_providers.rs`).
        const save = (update: object) => { written.push({ ...config, models: updateProviderModelSettings(config?.models, provider, update) }); };
        const merged = (saved: any) => ({ effortTiers: mergeEffortTiersWithDefaults(provider, saved), defaults: getDefaultEffortTiers(provider) ?? {} });
        const change = (update: any, answer: unknown) => { checkAgentProvider(provider); save(update); return answer; };
        const replaceTiers = (next: any, models: any[]) => {
            checkAgentProvider(provider);
            const effortTiers = checkEffortTiers(next);
            checkEffortTiersOffered(provider, effortTiers, models);
            return change({ effortTiers }, merged(effortTiers));
        };
        const efforts = cleanModelEfforts({ a: 'low', b: '', '': 'high', 7: 'max' });
        await attempt('settings', () => providerModelSettings(config?.models, provider));
        await attempt('enable', () => change({ enabled: ['x', 'y'] }, ['x', 'y']));
        await attempt('efforts', () => change({ reasoningEfforts: efforts }, efforts));
        await attempt('tiers', () => { checkAgentProvider(provider); return merged(providerModelSettings(config?.models, provider).effortTiers); });
        for (const next of tiers) {
            await attempt('replaceTiers', () => replaceTiers(next, catalog));
            await attempt('replaceTiers without a catalog', () => replaceTiers(next, []));
        }
        for (const error of errors) await attempt('query', () => queryProviderModel(make([], error), provider, { prompt: ' hi ', model: ' ' }));
        for (const timeoutMs of [0, 5, 90_000.5, 1e9, NaN, -4]) await attempt('query timeout', () => queryProviderModel(ctx, provider, { prompt: 'hi', model: ' m ', timeoutMs }));
        await attempt('query nothing', () => queryProviderModel(ctx, provider, { prompt: '  ' }));
    }
    return results;
}

it('answers as the TypeScript it replaced', async () => {
    const actual = JSON.parse(JSON.stringify({
        quotaPause: quotaPause(), usageLimit: await usageLimit(), restartResume: await restartResume(), modelSettings: await modelSettings(),
    })) as Record<string, unknown[]>;
    if (process.env.RECORD_PROVIDER_RULES) {
        // Many inputs share an answer: each answer once, then one index per input.
        const lines = Object.entries(actual).map(([name, cases]) => {
            const texts = cases.map(answer => JSON.stringify(answer));
            const answers = [...new Set(texts)];
            return `${JSON.stringify(name)}:{"answers":[\n${answers.join(',\n')}\n],"cases":${JSON.stringify(texts.map(text => answers.indexOf(text)))}}`;
        });
        fs.writeFileSync(GOLDEN, `{${lines.join(',\n')}}\n`);
    }
    const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as Record<string, { answers: unknown[]; cases: number[] }>;
    for (const [name, { answers, cases }] of Object.entries(golden)) {
        expect(actual[name].length, name).toBe(cases.length);
        cases.forEach((answer, index) => expect(actual[name][index], `${name} #${index}`).toEqual(answers[answer]));
    }
});
