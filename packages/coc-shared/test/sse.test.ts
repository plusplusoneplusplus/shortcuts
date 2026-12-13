import { describe, expect, it } from 'vitest';
import { parseSseBlock, parseSseBuffer } from '../src/sse';

describe('SSE frames', () => {
    it('joins data lines and preserves trailing whitespace', () => {
        expect(parseSseBlock('event: chunk\nid: 42\n:ok\nretry: 100\ndata:  \tfirst  \ndata: second\ndata:'))
            .toEqual({ event: 'chunk', id: '42', data: 'first  \nsecond\n' });
    });

    it('keeps empty data and unnamed events, ignoring blocks without data', () => {
        expect(parseSseBlock('data:')).toEqual({ data: '', event: undefined, id: undefined });
        expect(parseSseBlock('data: {}')?.data).toBe('{}');
        expect(parseSseBlock(':ok\nevent: ignored\nid: 1\nretry: 100')).toBeNull();
        expect(parseSseBlock('')).toBeNull();
    });

    it.each(['\n', '\r\n'])('retains a partial frame and handles split delimiters (%j)', newline => {
        const wire = ['event: chunk', 'data: {"content":"hello"}', '', 'data: {}', '', ''].join(newline);
        for (let split = 0; split <= wire.length; split++) {
            const first = parseSseBuffer(wire.slice(0, split));
            const second = parseSseBuffer(first.rest + wire.slice(split));
            expect([...first.frames, ...second.frames].map(f => f.data)).toEqual(['{"content":"hello"}', '{}']);
            expect(second.rest).toBe('');
        }
        expect(parseSseBuffer(`:ok${newline}${newline}data: partial`)).toEqual({ frames: [], rest: 'data: partial' });
    });
});
