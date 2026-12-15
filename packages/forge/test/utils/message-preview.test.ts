import { describe, it, expect } from 'vitest';
import { computeMessagePreview, computeReplyPreview } from '../../src/utils/message-preview';

describe('computeMessagePreview', () => {
    it('returns undefined for empty/nullish input', () => {
        expect(computeMessagePreview('')).toBeUndefined();
        expect(computeMessagePreview(undefined)).toBeUndefined();
        expect(computeMessagePreview(null)).toBeUndefined();
        expect(computeMessagePreview('   \n   ')).toBeUndefined();
    });

    it('strips fenced code blocks', () => {
        const r = computeMessagePreview('Before\n```ts\nconst x = 1;\n```\nAfter');
        expect(r).toBe('Before After');
    });

    it('strips inline code', () => {
        expect(computeMessagePreview('Use `npm run build` to compile')).toBe('Use to compile');
    });

    it('strips image markdown and unwraps links', () => {
        expect(computeMessagePreview('![alt](x.png) see [docs](http://x)')).toBe('see docs');
    });

    it('drops server-injected prompt blocks, including their text', () => {
        const content = '<chat-style>\nSelected style: Direct.\nLead with the answer.\n</chat-style>\n\n'
            + '<coc-chat-mode>\nread-only\n</coc-chat-mode>\n\nFix the stopped chat title';
        expect(computeMessagePreview(content)).toBe('Fix the stopped chat title');
    });

    it('is undefined when the message is only injected blocks', () => {
        expect(computeMessagePreview('<chat-style>\nSelected style: Direct.\n</chat-style>')).toBeUndefined();
    });

    it('strips html tags', () => {
        expect(computeMessagePreview('<b>hi</b> <i>there</i>')).toBe('hi there');
    });

    it('collapses whitespace', () => {
        expect(computeMessagePreview('a\n\n\tb   c')).toBe('a b c');
    });

    it('truncates to maxLength', () => {
        const long = 'x'.repeat(200);
        const out = computeMessagePreview(long, 50);
        expect(out?.length).toBe(50);
    });
});

describe('computeReplyPreview', () => {
    it('keeps inline code text', () => {
        expect(computeReplyPreview('Fixed `useInbox` in `InboxView.tsx`.')).toBe('Fixed useInbox in InboxView.tsx.');
    });

    it('skips heading and label lines and a leading report label', () => {
        expect(computeReplyPreview('## Outcome\n\nFound 3 stale plans.')).toBe('Found 3 stale plans.');
        expect(computeReplyPreview('Outcome:\n- Found 3 stale plans.')).toBe('Found 3 stale plans.');
        expect(computeReplyPreview('**Outcome:** Found 3 stale plans.')).toBe('Found 3 stale plans.');
        expect(computeReplyPreview('Outcome: Found 3 stale plans.\n\nFindings:\n1. One')).toBe('Found 3 stale plans. One');
    });

    it('drops markdown marks and bare URLs but keeps link text', () => {
        expect(computeReplyPreview('> **Note**: the _build_ passes. See https://github.com/o/r/pull/12 and [the PR](https://x/y).'))
            .toBe('Note: the build passes. See and the PR.');
        expect(computeReplyPreview('PR opened (https://github.com/o/r/pull/12).')).toBe('PR opened.');
    });

    it('keeps snake_case and table words', () => {
        expect(computeReplyPreview('| file | change |\n|---|---|\n| a_b_c.ts | renamed |')).toBe('file change a_b_c.ts renamed');
    });

    it('falls back to the plain preview when only marks are left', () => {
        expect(computeReplyPreview('https://github.com/o/r/pull/12')).toBe('https://github.com/o/r/pull/12');
        expect(computeReplyPreview('')).toBeUndefined();
    });
});
