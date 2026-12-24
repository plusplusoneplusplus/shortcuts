/**
 * The scenarios coc-server's admission of chat app requests replays too
 * (`rust/server/tests/messaging_admission.rs` in coc-native): each is run here
 * through Node's `admit`, so the two answer alike.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FrontMessaging } from '../../../src/server/messaging/front-messaging';

interface Scenario {
    name: string;
    controlled: boolean;
    source: 'whatsapp' | 'teams';
    followUp: boolean;
    workspaceId: string;
    processId: string;
    chat?: { workspaceId: string; botControl?: Record<string, unknown> };
    queue: 'takes' | 'refuses' | 'refusesAfterThread';
    expect: { outcome: string; error?: string; botControl: unknown; taskBotControl: boolean };
}

const file = path.join(__dirname, '../../fixtures/messaging-admission/scenarios.json');
const { scenarios } = JSON.parse(fs.readFileSync(file, 'utf8')) as { scenarios: Scenario[] };

async function run(scenario: Scenario) {
    const chats: Record<string, any> = {};
    if (scenario.chat) {
        const { workspaceId, botControl } = scenario.chat;
        chats[scenario.processId] = { id: scenario.processId, metadata: { workspaceId, ...(botControl ? { botControl } : {}) } };
    }
    const store = {
        getProcess: async (id: string) => chats[id],
        updateProcess: async (id: string, change: object) => { Object.assign(chats[id], change); },
    };
    const messaging = new FrontMessaging({ store: store as never, queueStored: async () => {}, channel: { call: async () => null as never } });
    const tasks: { botControl?: unknown }[] = [];
    const enqueue = async (request: { taskId: string; botControl?: unknown }) => {
        if (scenario.queue === 'refusesAfterThread') {
            const control = chats[scenario.processId].metadata.botControl;
            chats[scenario.processId] = { ...chats[scenario.processId], metadata: { ...chats[scenario.processId].metadata, botControl: { ...control, externalThreadUrl: 'https://web.whatsapp.com/x' } } };
        }
        if (scenario.queue !== 'takes') {throw new Error('Queue is full');}
        tasks.push(request);
        return request.taskId;
    };
    const queries = messaging.front({
        controlsChats: () => scenario.controlled, projectOrchestrator: async () => undefined,
        enqueue: { whatsapp: enqueue, teams: enqueue }, getTask: () => undefined,
        answerQuestions: async () => true, launchTeamsOwnCommand: async () => {},
    }).queries!;
    const request = {
        kind: 'admit', source: scenario.source, taskId: 't1', workspaceId: scenario.workspaceId, processId: scenario.processId,
        followUp: scenario.followUp, text: 'Run the tests', mode: null, images: {},
    };
    const answer = await queries['messaging-request']({ input: JSON.stringify(request) }) as { outcome: string; error?: string };
    return {
        outcome: answer.outcome,
        ...(answer.error !== undefined ? { error: answer.error } : {}),
        botControl: chats[scenario.processId]?.metadata.botControl ?? null,
        taskBotControl: tasks.some(task => task.botControl !== undefined),
    };
}

describe('a chat app request', () => {
    it.each(scenarios.map(scenario => [scenario.name, scenario] as const))('%s', async (_name, scenario) => {
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        expect(await run(scenario)).toEqual(scenario.expect);
        logged.mockRestore();
    });
});
