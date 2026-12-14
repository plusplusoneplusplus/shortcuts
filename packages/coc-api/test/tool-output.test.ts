import { describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { MessageSchema, ToolCallStatus } from '../src/gen/coc/v1/chat_pb';
import { bareToolName, limitToolOutputs } from '../src/tool-output';

const message = () => create(MessageSchema, {
    id: 't1',
    parts: [
        { id: 'text-1', kind: { case: 'text', value: 'hi' } },
        { id: 'tool-a', kind: { case: 'toolCall', value: { name: 'grep', output: 'héllo world', status: ToolCallStatus.SUCCEEDED } } },
    ],
});
const outputOf = (m: ReturnType<typeof message>) => m.parts[1].kind.case === 'toolCall' ? m.parts[1].kind.value.output : undefined;

describe('limitToolOutputs', () => {
    it('leaves messages alone when no cap is set', () => {
        const m = message();
        expect(limitToolOutputs(m, undefined)).toBe(m);
    });

    it('drops outputs at 0 and cuts on a character boundary, without touching the input', () => {
        const m = message();
        expect(outputOf(limitToolOutputs(m, 0))).toBe('');
        expect(outputOf(limitToolOutputs(m, 2))).toBe('h'); // 'é' is 2 bytes: not split
        expect(outputOf(limitToolOutputs(m, 3))).toBe('hé');
        expect(outputOf(m)).toBe('héllo world');
        expect(limitToolOutputs(m, 0).parts[0]).toEqual(m.parts[0]);
    });

    it('cuts each string in the input JSON and keeps it valid JSON', () => {
        const input = JSON.stringify({ path: 'a.ts', content: 'x'.repeat(5000), edits: [{ old: 'y'.repeat(300) }], line: 4 });
        const m = create(MessageSchema, { parts: [{ id: 'tool-w', kind: { case: 'toolCall', value: { name: 'write', inputJson: input, output: 'ok' } } }] });
        const part = limitToolOutputs(m, 100).parts[0];
        const json = part.kind.case === 'toolCall' ? part.kind.value.inputJson : '';
        expect(JSON.parse(json)).toEqual({ path: 'a.ts', content: 'x'.repeat(100), edits: [{ old: 'y'.repeat(100) }], line: 4 });
        expect(part.kind.case === 'toolCall' && part.kind.value.output).toBe('ok');
        // Small inputs stay byte-for-byte.
        expect(limitToolOutputs(m, 100_000).parts[0]).toEqual(m.parts[0]);
    });

    it('drops input that stays far over the cap or is not JSON', () => {
        const many = JSON.stringify({ files: Array.from({ length: 200 }, (_, i) => `file-${i}.ts`) });
        const broken = '{"a": ' + 'z'.repeat(500);
        const of = (inputJson: string) => {
            const m = create(MessageSchema, { parts: [{ id: 'tool-x', kind: { case: 'toolCall', value: { name: 'x', inputJson } } }] });
            const part = limitToolOutputs(m, 50).parts[0];
            return part.kind.case === 'toolCall' ? part.kind.value.inputJson : undefined;
        };
        expect(of(many)).toBe('');
        expect(of(broken)).toBe('');
    });

    it('keeps listed tools whole under the cap, matching bare names', () => {
        const call = (name: string) => ({ id: `tool-${name}`, kind: { case: 'toolCall' as const, value: { name, inputJson: '{"thread":"x"}', output: 'Task #3 created' } } });
        const m = create(MessageSchema, { parts: [call('mcp__coc_llm_tools__start_thread'), call('coc_llm_tools-TaskCreate'), call('grep')] });
        const out = limitToolOutputs(m, 0, ['start_thread', 'mcp__other__TaskCreate']).parts.map(p => p.kind.case === 'toolCall' ? [p.kind.value.inputJson, p.kind.value.output] : []);
        expect(out).toEqual([['{"thread":"x"}', 'Task #3 created'], ['{"thread":"x"}', 'Task #3 created'], ['', '']]);
        expect([bareToolName('mcp__coc_llm_tools__update_checklist'), bareToolName('coc_llm_tools-TodoWrite'), bareToolName('TaskUpdate')])
            .toEqual(['update_checklist', 'TodoWrite', 'TaskUpdate']);
    });
});
