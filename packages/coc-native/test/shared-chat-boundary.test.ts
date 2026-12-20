import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as browser from '@plusplusoneplusplus/coc-shared/chat/visible-prompt-text';
import * as sse from '@plusplusoneplusplus/coc-shared/sse';
import { PAGE_TURNS } from '@plusplusoneplusplus/coc-shared/history-paging';
import * as native from '../src/shared-chat';
import { renderSharedChatTypes } from '../scripts/shared-chat-types.mjs';

function comparePrompt(text: string | null | undefined): void {
    expect(native.visiblePromptText(text), JSON.stringify(text)).toStrictEqual(browser.visiblePromptText(text));
    expect(native.buildPromptPreview(text), JSON.stringify(text)).toStrictEqual(browser.buildPromptPreview(text));
    expect(native.attachedFileBlocks(text), JSON.stringify(text)).toStrictEqual(browser.attachedFileBlocks(text));
    if (typeof text === 'string') {
        expect(native.stripAttachedFileBlocks(text), JSON.stringify(text)).toStrictEqual(browser.stripAttachedFileBlocks(text));
    }
    for (const customTitle of [undefined, null, '', ' \ufeff', ' Custom \ud800']) {
        for (const title of [undefined, null, '', '\u0085', ' Generated ']) {
            const source = { customTitle, title, promptPreview: text };
            expect(native.chatDisplayTitle(source)).toStrictEqual(browser.chatDisplayTitle(source));
            expect(native.loadNativeSharedChat().chatDisplayTitle(source)).toStrictEqual(browser.chatDisplayTitle(source));
        }
    }
}

describe('shared chat Rust boundary', () => {
    it('preserves injected blocks, cut previews, whitespace and UTF-16 code units', () => {
        const texts = [null, undefined, '', ' Fix this ', 'Why <chat-style>x</chat-style> here?',
            '\u0085\u001c user \u0085', '\ufeff\u00a0 words \u3000', 'a'.repeat(76) + '\ud83d\ude00' + 'x'.repeat(10),
            'a'.repeat(81), 'a'.repeat(80), '\ud800 end \udc00', 'a'.repeat(77) + '\ud800' + 'b'.repeat(8)];
        for (const tag of browser.INJECTED_PROMPT_BLOCK_TAGS) {
            for (const suffix of ['', ' User text ', '\ud800', '\n\n' + 'x'.repeat(100)]) {
                texts.push(`<${tag}>\nInstructions \ud800\n</${tag}>` + suffix, `<${tag}>cut...`);
            }
        }
        texts.push(browser.INJECTED_PROMPT_BLOCK_TAGS.map(tag => `<${tag}>x</${tag}>`).reverse().join('\n') + '\nPrompt');
        for (const text of texts) comparePrompt(text);
        expect(native.chatDisplayTitle(null)).toBe('');
        expect(native.chatDisplayTitle(undefined)).toBe('');
    });

    it('preserves trailing files, quoted markup, duplicate attributes, numeric sizes and partial blocks', () => {
        const block = (attrs: string, body: string) => `<attached_file${attrs}>\n${body}\n</attached_file>`;
        const blocks = [
            block('', 'inline'),
            block(' name="a &amp;quot;&quot;&lt;&gt;.txt" size="0003" type="text/plain"', '\ud800 body'),
            block(' name="old" name="new" path="p\ud800" type="" size="9007199254740993"', 'path description'),
            block(' name="x" size="-1"', ''),
            block(' name="x" size="1.5"', 'body'),
            block(' name="x" size="' + '9'.repeat(400) + '"', 'body'),
            block(' name="x" extra="yes"', 'nested\n<attached_file name="inner">\nx\n</attached_file>'),
            '<attached_file name="x">\r\nbody\r\n</attached_file>',
            '<attached_file name="x">\nbody\n</attached_file>\nnot a file',
        ];
        for (const first of blocks) {
            for (const second of ['', '\n\n' + blocks[1], '\n\n<attached_file name="cut', '\n\n<attached_file>', '\n\ntext']) {
                for (const prefix of ['', 'User\n\n', 'Quoted ', '<chat-style>x</chat-style>\nUser\n\n']) {
                    comparePrompt(prefix + first + second);
                }
            }
        }
        const text = 'User\n\n' + blocks[1] + '\n\n' + blocks[2];
        for (let cut = 0; cut <= text.length; cut++) comparePrompt(text.slice(0, cut));
    });

    it('matches SSE metadata, empty payloads, mixed delimiters and every chunk boundary', () => {
        const blocks = [
            '', ':heartbeat', 'event: ignored\nid: 1', 'data:', 'data: \ufeff\ud800  ',
            'event: old\nid: old\nevent:\nid:\ndata: \tfirst  \ndata: second\ndata:',
            ' data: ignored\ndata:no-space\rdata: same line',
            'event: \u0085\ndata: \u0085\udc00', 'data: trailing\r',
        ];
        for (const block of blocks) {
            expect(native.parseSseBlock(block)).toStrictEqual(sse.parseSseBlock(block));
        }
        for (const delimiter of ['\n\n', '\r\n\r\n', '\n\r\n', '\r\n\n']) {
            const wire = blocks.join(delimiter) + delimiter + 'data: incomplete \ud800';
            expect(native.parseSseBuffer(wire)).toStrictEqual(sse.parseSseBuffer(wire));
            for (let cut = 0; cut <= wire.length; cut++) {
                const first = native.parseSseBuffer(wire.slice(0, cut));
                const second = native.parseSseBuffer(first.rest + wire.slice(cut));
                expect([...first.frames, ...second.frames]).toStrictEqual(sse.parseSseBuffer(wire).frames);
                expect(second.rest).toBe(sse.parseSseBuffer(wire).rest);
            }
        }
    });

    it('generates browser types and constants from the built Rust capability', () => {
        const bindings = fs.readFileSync(path.join(__dirname, '../src/native-bindings.ts'), 'utf8');
        const constants = native.loadNativeSharedChat().sharedChatConstants();
        const expected = renderSharedChatTypes(bindings, constants);
        for (const file of ['../src/generated-chat-types.ts', '../../coc-shared/src/chat/generated-types.ts']) {
            expect(fs.readFileSync(path.join(__dirname, file), 'utf8')).toBe(expected);
        }
        expect(constants.pageTurns).toBe(PAGE_TURNS);
        expect(constants.injectedPromptBlockTags).toStrictEqual(browser.INJECTED_PROMPT_BLOCK_TAGS);
        expect(expected).not.toMatch(/\bimport\b|\brequire\b/);
        expect(() => renderSharedChatTypes('', constants)).toThrow(/omitted shared chat type/);
        expect(() => renderSharedChatTypes(bindings, {})).toThrow(/omitted shared chat constants/);
    });
});
