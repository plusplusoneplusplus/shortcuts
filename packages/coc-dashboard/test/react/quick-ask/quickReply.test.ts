import { describe, expect, it } from 'vitest';
import { formatQuotedReply, toBlockquote } from '../../../src/react/features/chat/quick-ask/quickReply';

describe('quickReply', () => {
    it('quotes the selection, then the reply', () => {
        expect(formatQuotedReply('Two PRs are in CI.', '  Which two? ')).toBe('> Two PRs are in CI.\n\nWhich two?');
    });

    it('quotes every line and keeps blank lines inside the quote', () => {
        expect(toBlockquote('a\r\n\r\nb')).toBe('> a\n>\n> b');
    });

    it('cuts very long selections', () => {
        expect(toBlockquote('x'.repeat(10), 4)).toBe('> xxxx…');
    });

    it('returns empty for a blank reply', () => {
        expect(formatQuotedReply('quote', '   ')).toBe('');
    });
});
