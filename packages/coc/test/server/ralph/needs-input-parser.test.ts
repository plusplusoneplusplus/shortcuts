import { describe, expect, it } from 'vitest';
import { parseNeedsInputRequest } from './helpers/native-ralph-probes';

// The error texts of rejected batches are pinned by the native golden
// (packages/coc-native/rust/core/tests/fixtures/ralph); here a rejected batch
// is one the iteration decision does not wait on.
const MAX_QUESTIONS = 5;
const MAX_BLOCK_CHARS = 20_000;

const validQuestion = {
    question: 'Which storage backend should the cache use?',
    type: 'select',
    options: [
        { value: 'sqlite', label: 'SQLite' },
        { value: 'fs', label: 'Files', description: 'One JSON file per entry' },
    ],
    defaultValue: 'sqlite',
    recommendation: 'sqlite',
};

function block(payload: unknown): string {
    return `I hit a blocker.\n\nRALPH_NEEDS_INPUT\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\`\n`;
}

describe('RALPH_NEEDS_INPUT question batch parsing', () => {
    it('finds nothing when the token is missing', () => {
        expect(parseNeedsInputRequest('Done.\nRALPH_NEXT')).toBeUndefined();
    });

    it('ignores the token inside a longer identifier', () => {
        expect(parseNeedsInputRequest('RALPH_NEEDS_INPUTS {"context":"x","questions":[{"question":"Q","type":"text","recommendation":"r"}]}')).toBeUndefined();
    });

    it('parses a valid fenced block', () => {
        const request = parseNeedsInputRequest(block({
            context: 'The [decision] item conflicts with the repo.',
            questions: [validQuestion, { question: 'Proceed?', type: 'yes-no', recommendation: 'yes' }],
        }));
        expect(request).toEqual({
            context: 'The [decision] item conflicts with the repo.',
            questions: [validQuestion, { question: 'Proceed?', type: 'yes-no', recommendation: 'yes' }],
        });
    });

    it('parses a bare JSON block and CRLF line endings', () => {
        const response = 'RALPH_NEEDS_INPUT\r\n{"context":"ctx","questions":[{"question":"Name?","type":"text","recommendation":"foo"}]}\r\n';
        expect(parseNeedsInputRequest(response)).toBeDefined();
    });

    it('accepts multi-select recommendations as arrays', () => {
        expect(parseNeedsInputRequest(block({
            context: 'ctx',
            questions: [{ ...validQuestion, type: 'multi-select', defaultValue: ['fs'], recommendation: ['sqlite', 'fs'] }],
        }))).toBeDefined();
    });

    it('drops unknown fields', () => {
        expect(parseNeedsInputRequest(block({
            context: 'ctx',
            extra: true,
            questions: [{ question: 'Q?', type: 'confirm', recommendation: 'yes', junk: 1 }],
        }))).toEqual({ context: 'ctx', questions: [{ question: 'Q?', type: 'confirm', recommendation: 'yes' }] });
    });

    it.each([
        ['no block', 'RALPH_NEEDS_INPUT\nplease help'],
        ['malformed JSON', 'RALPH_NEEDS_INPUT\n```json\n{"context": \n```'],
        ['array root', 'RALPH_NEEDS_INPUT\n```json\n[1]\n```'],
    ])('rejects %s', (_label, response) => {
        expect(parseNeedsInputRequest(response)).toBeUndefined();
    });

    it.each([
        ['missing context', { questions: [validQuestion] }],
        ['blank context', { context: '  ', questions: [validQuestion] }],
        ['empty questions', { context: 'c', questions: [] }],
        ['bad type', { context: 'c', questions: [{ ...validQuestion, type: 'radio' }] }],
        ['missing question text', { context: 'c', questions: [{ ...validQuestion, question: '' }] }],
        ['select without options', { context: 'c', questions: [{ question: 'Q', type: 'select', recommendation: 'a' }] }],
        ['bad option', { context: 'c', questions: [{ ...validQuestion, options: [{ value: 'a' }] }] }],
        ['missing recommendation', { context: 'c', questions: [{ question: 'Q', type: 'text' }] }],
        ['empty recommendation array', { context: 'c', questions: [{ question: 'Q', type: 'text', recommendation: [] }] }],
        ['bad defaultValue', { context: 'c', questions: [{ ...validQuestion, defaultValue: 3 }] }],
    ])('rejects %s', (_label, payload) => {
        expect(parseNeedsInputRequest(block(payload))).toBeUndefined();
    });

    it('rejects more than the maximum number of questions', () => {
        const questions = Array.from({ length: MAX_QUESTIONS + 1 }, () => validQuestion);
        expect(parseNeedsInputRequest(block({ context: 'c', questions }))).toBeUndefined();
        expect(parseNeedsInputRequest(block({ context: 'c', questions: questions.slice(1) }))).toBeDefined();
    });

    it('rejects an oversized block', () => {
        const context = 'x'.repeat(MAX_BLOCK_CHARS);
        expect(parseNeedsInputRequest(block({ context, questions: [validQuestion] }))).toBeUndefined();
    });

    it('rejects more than one question batch', () => {
        const payload = { context: 'c', questions: [validQuestion] };
        expect(parseNeedsInputRequest(`${block(payload)}\nAnd also:\n${block(payload)}`)).toBeUndefined();
    });

    it.each(['bare', 'mixed'])('rejects a second %s question batch', (format) => {
        const payload = JSON.stringify({ context: 'c', questions: [validQuestion] });
        const response = format === 'bare'
            ? `RALPH_NEEDS_INPUT\n${payload}\n${payload}`
            : `${block(JSON.parse(payload))}\n${payload}`;
        expect(parseNeedsInputRequest(response)).toBeUndefined();
    });

    it('does not count unrelated fenced JSON as a second batch', () => {
        const payload = { context: 'c', questions: [validQuestion] };
        expect(parseNeedsInputRequest(`${block(payload)}\n\`\`\`json\n{"note":1}\n\`\`\`\n`)).toBeDefined();
    });
});
