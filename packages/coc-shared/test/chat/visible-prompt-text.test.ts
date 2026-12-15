import { describe, expect, it } from 'vitest';
import { buildPromptPreview, chatDisplayTitle, visiblePromptText } from '../../src/chat/visible-prompt-text';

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
