import { describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { MessageSchema, ToolCallStatus } from '../src/gen/coc/v1/chat_pb';
import { limitToolOutputs } from '../src/tool-output';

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
});
