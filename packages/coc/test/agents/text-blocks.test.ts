import { describe, expect, it, vi } from 'vitest';
import { separateTextBlock, TurnText } from '../../src/agents/text-blocks';

describe('separateTextBlock', () => {
    it('starts a new paragraph when two blocks would run together', () => {
        expect(separateTextBlock('How can I help.', "I'm using the tool")).toBe("\n\nI'm using the tool");
    });

    describe('TurnText', () => {
        it('streams and accumulates blocks without splitting their deltas', () => {
            const onChunk = vi.fn();
            const reply = new TurnText(onChunk);
            reply.append('First');
            reply.append(' note.');
            reply.append('Second', true);
            reply.append(' note.');
            reply.finish();

            expect(onChunk.mock.calls).toEqual([['First'], [' note.'], ['\n\nSecond'], [' note.'], ['']]);
            expect(reply.lastChunk).toBe(' note.');
            expect(reply.response).toBe('First note.\n\nSecond note.');
        });

        it('keeps the emitted text when a stream callback throws', () => {
            const reply = new TurnText(() => { throw new Error('callback failed'); });
            expect(() => reply.append('hello')).toThrow('callback failed');
            expect(reply.response).toBe('hello');
        });

        it('distinguishes an empty emitted chunk from no chunks', () => {
            const reply = new TurnText();
            expect(reply.hasChunks).toBe(false);
            reply.append('');
            expect(reply.hasChunks).toBe(true);
            expect(reply.response).toBe('');
        });
    });

    it('leaves the first block alone', () => {
        expect(separateTextBlock(undefined, 'Hello')).toBe('Hello');
        expect(separateTextBlock('', 'Hello')).toBe('Hello');
        expect(separateTextBlock('   ', 'Hello')).toBe('Hello');
    });

    it('keeps blocks that already have whitespace at the seam', () => {
        expect(separateTextBlock('Hello', ' world')).toBe(' world');
        expect(separateTextBlock('Hello ', 'world')).toBe('world');
        expect(separateTextBlock('Done.\n\n', 'Next')).toBe('Next');
        expect(separateTextBlock('Done.', '\nNext')).toBe('\nNext');
    });

    it('completes a single trailing newline into a paragraph break', () => {
        expect(separateTextBlock('Done.\n', 'Next')).toBe('\nNext');
    });

    it('does not add a separator for a blank block', () => {
        expect(separateTextBlock('Done.', '')).toBe('');
        expect(separateTextBlock('Done.', '  ')).toBe('  ');
    });
});
