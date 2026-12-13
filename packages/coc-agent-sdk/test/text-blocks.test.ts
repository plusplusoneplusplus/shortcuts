import { describe, expect, it } from 'vitest';
import { separateTextBlock } from '../src/text-blocks';

describe('separateTextBlock', () => {
    it('starts a new paragraph when two blocks would run together', () => {
        expect(separateTextBlock('How can I help.', "I'm using the tool")).toBe("\n\nI'm using the tool");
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
