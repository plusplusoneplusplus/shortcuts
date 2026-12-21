import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { createCodexExecTurn, readCodexToolItem, serializeToolResultWithImages, type CodexExecOutput } from '@plusplusoneplusplus/coc-native';
import type { ToolEvent } from '../../../src/agents/types';

// Recorded from the TypeScript item normalization this port replaced
// (packages/coc-native/rust/core/tests/fixtures/codex_items/generate-golden.cjs).
const GOLDEN = path.resolve(__dirname, '../../../../coc-native/rust/core/tests/fixtures/codex_items/golden.json');
const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as {
    items: Array<{ item: Record<string, unknown>; started: unknown; completed: unknown; terminal: boolean; todoList: boolean; todo: unknown }>;
    results: Array<{ value: unknown; serialized: string | null }>;
};

/** The golden's shape: the stub tracker answered `{ enriched: true, changes }`. */
function asGolden(phase: 'started' | 'completed', item: Record<string, unknown>): unknown {
    const view = readCodexToolItem(item, phase);
    if (view.todoList || !view.tool) return null;
    const { enrichChanges, ...tool } = view.tool;
    const parameters = enrichChanges ? { enriched: true, changes: tool.parameters.changes } : tool.parameters;
    return JSON.parse(JSON.stringify({ ...tool, parameters }));
}

describe('Codex items through coc-native', () => {
    it.each(golden.items.map(c => [JSON.stringify(c.item), c] as const))('matches the TypeScript for %s', (_label, c) => {
        expect(asGolden('started', c.item)).toEqual(c.started);
        expect(asGolden('completed', c.item)).toEqual(c.completed);
        expect(readCodexToolItem(c.item, 'updated').completed).toBe(!c.todoList && c.terminal);
        const view = readCodexToolItem(c.item, 'started');
        expect(view.todoList).toBe(c.todoList);
        expect(view.todoItems ?? null).toEqual(c.todoList ? c.todo : null);
    });

    it.each(golden.results.map(c => [JSON.stringify(c.value), c] as const))('serializes %s like the TypeScript', (_label, c) => {
        expect(serializeToolResultWithImages(c.value) ?? null).toBe(c.serialized);
    });

    it('treats unserializable results as having no images', () => {
        const cyclic: Record<string, unknown> = { type: 'image', data: 'QUJD', mimeType: 'image/png' };
        cyclic.self = cyclic;
        expect(serializeToolResultWithImages(cyclic)).toBeUndefined();
        expect(serializeToolResultWithImages(undefined)).toBeUndefined();
        expect(serializeToolResultWithImages({ n: 1n })).toBeUndefined();
    });

    it('reads undefined as no item', () => {
        expect(readCodexToolItem(undefined, 'completed')).toEqual({ todoList: false, completed: true });
    });
});

describe('Codex turn tool bookkeeping (native)', () => {
    /** Feeds item events through a native turn the way the Codex service runs it. */
    function harness() {
        const turn = createCodexExecTurn();
        const events: ToolEvent[] = [];
        const enrichParameters = async (changes: unknown[]) => ({ changes, diff: 'DIFF' });
        const run = async (outputs: CodexExecOutput[]): Promise<void> => {
            for (const output of outputs) {
                if (output.kind === 'tool') events.push(JSON.parse(output.text!) as ToolEvent);
                if (output.kind === 'enrich') {
                    const parameters = await enrichParameters(JSON.parse(output.text!) as unknown[]);
                    await run(turn.enriched(JSON.stringify(parameters), 1));
                }
            }
        };
        const handle = (item: unknown, phase: string) =>
            run(turn.push(JSON.stringify({ type: `item.${phase}`, item }), 1));
        const toolCalls = () => new Map((JSON.parse(turn.toolCalls) as Array<{ id: string }>).map(call => [call.id, call]));
        return { events, toolCalls, handle };
    }

    it('starts once, promotes a terminal update and enriches completed file changes', async () => {
        const { events, toolCalls, handle } = harness();
        const changes = [{ path: 'a.ts', kind: 'add' }];
        await handle({ type: 'fileChange', id: 'f1', changes, status: 'inProgress' }, 'started');
        await handle({ type: 'fileChange', id: 'f1', changes, status: 'inProgress' }, 'updated');
        await handle({ type: 'fileChange', id: 'f1', changes, status: 'completed' }, 'updated');
        await handle({ type: 'fileChange', id: 'f1', changes, status: 'completed' }, 'completed');
        expect(events).toEqual([
            { type: 'tool-start', toolCallId: 'f1', toolName: 'apply_patch', parameters: { changes } },
            { type: 'tool-complete', toolCallId: 'f1', toolName: 'apply_patch', parameters: { changes, diff: 'DIFF' }, result: 'add: a.ts' },
        ]);
        expect(toolCalls().get('f1')).toMatchObject({ status: 'completed', result: 'add: a.ts', args: { changes, diff: 'DIFF' } });
    });

    it('reports a completion without a start as start then failure', async () => {
        const { events, toolCalls, handle } = harness();
        await handle({ type: 'commandExecution', id: 'c1', command: 'false', exitCode: 1, status: 'failed' }, 'completed');
        expect(events).toEqual([
            { type: 'tool-start', toolCallId: 'c1', toolName: 'shell', parameters: { command: 'false' } },
            { type: 'tool-failed', toolCallId: 'c1', toolName: 'shell', error: 'Command failed with exit code 1' },
        ]);
        expect(toolCalls().get('c1')).toMatchObject({ status: 'failed', error: 'Command failed with exit code 1' });
    });

    it('reports each changed todo list once', async () => {
        const { events, handle } = harness();
        const list = { type: 'todo_list', id: 't1', items: [{ text: 'one', completed: false }] };
        await handle(list, 'started');
        await handle(list, 'updated');
        await handle({ ...list, items: [{ text: 'one', completed: true }] }, 'completed');
        await handle({ type: 'todo_list', id: 't1', items: [] }, 'completed');
        expect(events.map(e => [e.type, e.toolName, (e as { parameters?: unknown }).parameters])).toEqual([
            ['tool-start', 'todo_list', { items: [{ text: 'one', completed: false }] }],
            ['tool-complete', 'todo_list', { items: [{ text: 'one', completed: false }] }],
            ['tool-start', 'todo_list', { items: [{ text: 'one', completed: true }] }],
            ['tool-complete', 'todo_list', { items: [{ text: 'one', completed: true }] }],
        ]);
    });

    it('ignores items that are not tool calls', async () => {
        const { events, handle } = harness();
        await handle({ type: 'reasoning', id: 'r', text: 'hi' }, 'completed');
        await handle(undefined, 'completed');
        expect(events).toEqual([]);
    });
});
