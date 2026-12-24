import { describe, expect, it } from 'vitest';
import { attachedFileBlocks, buildPromptPreview, buildPromptPreviewWithContext, chatDisplayTitle, splitTurnFiles, stripAttachedFileBlocks, visiblePromptText, visiblePromptTextWithContext } from '../../src/chat/visible-prompt-text';

const STYLE_BLOCK = '<chat-style>\nSelected style: Direct.\nLead with the answer or action.\n</chat-style>';

describe('visiblePromptText', () => {
    it('keeps plain user text', () => {
        expect(visiblePromptText('Fix the build')).toBe('Fix the build');
    });

    it('drops leading injected blocks in any order', () => {
        const text = [
            STYLE_BLOCK,
            '<selected_skills>\nThe user explicitly selected these skills: impl.\n</selected_skills>',
            '<coc-chat-mode>\nread-only\n</coc-chat-mode>',
            'Fix the build',
        ].join('\n\n');
        expect(visiblePromptText(text)).toBe('Fix the build');
    });

    it('drops the ask_user resume instructions and keeps the answers', () => {
        const text = '<coc-ask-user-resume>\nYour earlier turn ended.\n</coc-ask-user-resume>\n\n1. Question: "Which DB?"\n   Answer: postgres';
        expect(visiblePromptText(text)).toBe('1. Question: "Which DB?"\n   Answer: postgres');
        expect(buildPromptPreview(text)).toBe('1. Question: "Which DB?"\n   Answer: postgres');
        expect(visiblePromptText('Why is <coc-ask-user-resume>x</coc-ask-user-resume> here?')).toBe('Why is <coc-ask-user-resume>x</coc-ask-user-resume> here?');
    });

    it('returns empty for a preview cut inside a block', () => {
        // promptPreview is cut at 80 characters, before the closing tag.
        const cut = `${STYLE_BLOCK}\n\nFix the build`.substring(0, 77) + '...';
        expect(visiblePromptText(cut)).toBe('');
    });

    it('returns empty when only injected blocks remain, or for nullish input', () => {
        expect(visiblePromptText(STYLE_BLOCK)).toBe('');
        expect(visiblePromptText('')).toBe('');
        expect(visiblePromptText(undefined)).toBe('');
        expect(visiblePromptText(null)).toBe('');
    });

    it('keeps a block the user quoted after their own text', () => {
        expect(visiblePromptText('Why does <chat-style>x</chat-style> show?')).toBe('Why does <chat-style>x</chat-style> show?');
    });
});

describe('chatDisplayTitle', () => {
    it('prefers custom title, then generated title', () => {
        expect(chatDisplayTitle({ customTitle: 'Mine', title: 'Generated', promptPreview: 'Prompt' })).toBe('Mine');
        expect(chatDisplayTitle({ title: 'Generated', promptPreview: 'Prompt' })).toBe('Generated');
    });

    it('falls back to the visible prompt text, never the style block', () => {
        expect(chatDisplayTitle({ promptPreview: `${STYLE_BLOCK}\n\nFix the build` })).toBe('Fix the build');
        expect(chatDisplayTitle({ promptPreview: `${STYLE_BLOCK.substring(0, 77)}...` })).toBe('');
    });

    it('ignores blank titles', () => {
        expect(chatDisplayTitle({ customTitle: '  ', title: '', promptPreview: 'Prompt' })).toBe('Prompt');
        expect(chatDisplayTitle(undefined)).toBe('');
    });
});

describe('buildPromptPreview', () => {
    it('keeps short user text as is, without the injected blocks', () => {
        expect(buildPromptPreview(`${STYLE_BLOCK}\n\nFix the build`)).toBe('Fix the build');
    });

    it('cuts long user text to 80 characters', () => {
        const preview = buildPromptPreview(`${STYLE_BLOCK}\n\n${'a'.repeat(200)}`);
        expect(preview).toBe(`${'a'.repeat(77)}...`);
    });

    it('is empty when there is no user text', () => {
        expect(buildPromptPreview(STYLE_BLOCK)).toBe('');
        expect(buildPromptPreview(null)).toBe('');
    });
});

describe('attached file blocks', () => {
    const block = (attrs: string, body: string) => `<attached_file ${attrs}>\n${body}\n</attached_file>`;
    const prompt = 'Summarize'
        + '\n\n' + block('name="a &quot;b&quot;.txt" type="text/plain" size="2"', 'hi')
        + '\n\n' + block('name="r.pdf" path="/tmp/x/r.pdf" type="application/pdf" size="9"', 'A application/pdf file of 9 bytes.');

    it('lists the trailing blocks with name, path, type, size and inlined text', () => {
        expect(attachedFileBlocks(prompt)).toEqual([
            { name: 'a "b".txt', path: '', type: 'text/plain', size: 2, content: 'hi' },
            { name: 'r.pdf', path: '/tmp/x/r.pdf', type: 'application/pdf', size: 9, content: '' },
        ]);
        expect(attachedFileBlocks(block('name="old.txt"', 'x'))).toEqual([{ name: 'old.txt', path: '', type: '', size: -1, content: 'x' }]);
        expect(attachedFileBlocks('no files')).toEqual([]);
    });

    it('keeps the markup out of visible text and titles', () => {
        expect(visiblePromptText(prompt)).toBe('Summarize');
        expect(visiblePromptText(block('name="only.txt"', 'body'))).toBe('');
        expect(chatDisplayTitle({ promptPreview: prompt })).toBe(prompt);
        const typed = block('name="only.txt"', 'body');
        expect(chatDisplayTitle({ promptPreview: typed })).toBe(typed);
    });

    it('drops a block a preview cut short', () => {
        expect(stripAttachedFileBlocks(prompt.slice(0, prompt.length - 30))).toBe('Summarize');
        expect(stripAttachedFileBlocks('Hi\n\n<attached_file name="lo')).toBe('Hi');
        expect(stripAttachedFileBlocks('I typed <attached_file name="x"> myself')).toBe('I typed <attached_file name="x"> myself');
    });

    it('only removes the context that was recorded for the turn', () => {
        const typed = block('name="example.txt" type="text/plain" size="1"', 'x');
        const context = '\n\n' + block('name="a &quot;b&quot;&lt;.txt" type="text/plain" size="2"', 'hi')
            + '\n\n' + block('name="data.bin" path="/tmp/data.bin" type="application/octet-stream" size="2"', 'binary');
        expect(splitTurnFiles(typed, undefined)).toEqual({ text: typed, files: [] });
        const result = splitTurnFiles(typed + context, context);
        expect(result.text).toBe(typed);
        expect(result.files.map(file => file.name)).toEqual(['a "b"<.txt', 'data.bin']);
        expect(visiblePromptTextWithContext(STYLE_BLOCK + '\n\n' + typed + context, context)).toBe(typed);
        expect(buildPromptPreviewWithContext(typed, undefined)).toBe(typed);
        expect(buildPromptPreviewWithContext(context, context)).toBe('a "b"<.txt');
    });
});
