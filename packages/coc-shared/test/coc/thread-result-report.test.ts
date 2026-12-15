import { describe, expect, it } from 'vitest';
import {
    isThreadResultReceipt,
    parseThreadResultPayload,
    THREAD_RESULT_INSTRUCTIONS,
    THREAD_RESULT_PREFIX,
    threadResultEntries,
    threadResultSearchText,
} from '../../src/coc/thread-result-report';

const content = (json: string) => `${THREAD_RESULT_INSTRUCTIONS}\n\n${THREAD_RESULT_PREFIX}\n${json}`;

describe('thread result turns', () => {
    it('recognizes only the server receipt shape', () => {
        expect(isThreadResultReceipt(`thread-report-${'a1'.repeat(32)}`)).toBe(true);
        for (const id of [undefined, null, '', 'thread-report-', `thread-report-${'A1'.repeat(32)}`,
            `thread-report-${'a1'.repeat(32)}0`, `thread-report-${'a1'.repeat(32)}-notice`, 'teams-request-1']) {
            expect(isThreadResultReceipt(id), String(id)).toBe(false);
        }
    });

    it('parses the JSON object after the prefix, and nothing else', () => {
        expect(parseThreadResultPayload(content('{"title":"T"}'))).toEqual({ title: 'T' });
        for (const bad of ['{"title":', '["T"]', '"T"', 'null', '']) {
            expect(parseThreadResultPayload(content(bad)), bad).toBeNull();
        }
        expect(parseThreadResultPayload(THREAD_RESULT_INSTRUCTIONS)).toBeNull();
        expect(parseThreadResultPayload(undefined)).toBeNull();
    });

    it('indexes the title and the shown summary, never the instructions or other fields', () => {
        expect(threadResultSearchText(content(JSON.stringify({
            title: ' Fix stale restart ', outcome: 'completed', summary: '\nOpened PR #12. ',
            thread: { serverIdentity: 'srv', workspaceId: 'ws', threadId: 't' }, links: ['https://github.com/a/b/pull/12'],
        })))).toBe('Fix stale restart\nOpened PR #12.');
        expect(threadResultSearchText(content('{"title":"Run","summary":"partial","reason":" Could not clone "}')))
            .toBe('Run\nCould not clone');
        expect(threadResultSearchText(content('{"title":"Run","summary":"Used","reason":"  "}'))).toBe('Run\nUsed');
        expect(threadResultSearchText(content('{"title":42,"summary":"Only summary"}'))).toBe('Only summary');
        expect(threadResultSearchText(content('{"title":"Cut'))).toBe('');
        expect(threadResultSearchText(THREAD_RESULT_INSTRUCTIONS)).toBe('');
    });

    it('lists a single result as itself and a batch as its results', () => {
        expect(threadResultEntries(null)).toEqual([]);
        expect(threadResultEntries({ title: 'One' })).toEqual([{ title: 'One' }]);
        expect(threadResultEntries({ title: 'A and B', results: [{ title: 'A' }, null, 'x', [], { title: 'B' }] }))
            .toEqual([{ title: 'A' }, { title: 'B' }]);
    });

    it('indexes a batch by its combined title and summary', () => {
        expect(threadResultSearchText(content(JSON.stringify({ title: 'A and B', summary: 'A: done\nB: failed', results: [] }))))
            .toBe('A and B\nA: done\nB: failed');
    });
});
