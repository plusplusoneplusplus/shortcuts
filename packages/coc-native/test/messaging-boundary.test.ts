/**
 * N-API boundary tests for the relays' message text.
 *
 * `rust/core/tests/messaging.rs` pins the Rust to the TypeScript it replaced;
 * this replays the same golden through the addon and the wrapper, which keep
 * the old functions' defaults, error classes and answer union.
 */

import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    TEAMS_ANSWER_MAX_BYTES,
    TEAMS_CHANNEL_PREFIX,
    escapeTeamsHtml,
    escapeTeamsMarkdown,
    formatTeamsAnswerChunks,
    formatTeamsOutbound,
    formatTeamsQuestion,
    formatTeamsQuestionChunks,
    formatWhatsAppAnswer,
    formatWhatsAppResultChunks,
    parseQuestionReply,
    questionHint,
    questionOptionLines,
    relayFailureMessage,
    teamsCodeSpan,
    withoutMarkdownBlockquotes,
} from '../src/messaging';

const golden = JSON.parse(fs.readFileSync(
    path.join(__dirname, '../rust/core/tests/fixtures/messaging/golden.json'), 'utf8'));

function attempt<T>(run: () => T): { value: T } | { error: string; message: string } {
    try {
        return { value: run() };
    } catch (error) {
        return { error: (error as Error).name, message: (error as Error).message };
    }
}

describe('messaging text through the addon', () => {
    it('renders Markdown for Teams and WhatsApp like the old formatters', () => {
        for (const { text, ...expected } of golden.markdown) {
            expect({
                teams: attempt(() => formatTeamsOutbound(text, 'markdown')),
                html: formatTeamsOutbound(text, 'html'),
                answer: attempt(() => formatTeamsAnswerChunks(text, 'r-1')),
                whatsapp: attempt(() => formatWhatsAppAnswer(text)),
                command: attempt(() => withoutMarkdownBlockquotes(text)),
            }, JSON.stringify(text)).toEqual(expected);
        }
        for (const { text, ...expected } of golden.escapes) {
            expect({ markdown: escapeTeamsMarkdown(text), code: teamsCodeSpan(text), html: escapeTeamsHtml(text) })
                .toEqual(expected);
        }
        expect(formatTeamsOutbound('', 'markdown')).toContain(TEAMS_CHANNEL_PREFIX);
    });

    it('splits long answers with the old limits and error classes', () => {
        for (const { name, args, max, result } of golden.answers) {
            const [request, context, reserved, attribution] = args.map((arg: string | null) => arg ?? undefined);
            expect(attempt(() => formatTeamsAnswerChunks(
                golden.long[name], request, context, reserved, attribution, max ?? undefined,
            )), `${name} ${JSON.stringify(args)} ${max}`).toEqual(result);
        }
        for (const { name, receipt, chunks } of golden.labeled) {
            expect(formatWhatsAppResultChunks(golden.long[name] ?? '', receipt)).toEqual(chunks);
        }
        expect(() => formatTeamsAnswerChunks('x', 'r', undefined, undefined, 'compact', TEAMS_ANSWER_MAX_BYTES + 1))
            .toThrow(RangeError);
        expect(() => formatTeamsAnswerChunks('x', 'not an id')).toThrow(TypeError);
    });

    it('lays out relayed questions and reads replies to them', () => {
        for (const { question, html, chunks } of golden.teamsQuestions) {
            expect(formatTeamsQuestion(question)).toBe(html);
            expect(formatTeamsQuestionChunks(question)).toEqual(chunks);
        }
        for (const { shape, layout, hint, replies } of golden.questions) {
            expect(questionHint(shape)).toBe(hint);
            expect(questionOptionLines(shape)).toEqual(layout.options);
            for (const { text, reply } of replies) {
                expect(parseQuestionReply(shape, text), `${JSON.stringify(shape)} ${text}`).toStrictEqual(reply);
            }
        }
        expect(parseQuestionReply({ type: 'textarea' }, 'x'.repeat(1_000_001))).toEqual(golden.oversizedReply);
    });

    it('shows a chat only safe failure text', () => {
        for (const { evidence, closed, processError, text } of golden.failures) {
            expect(relayFailureMessage({ ...evidence, closed, processError: processError ?? undefined }, golden.safeTexts))
                .toBe(text);
        }
    });
});
