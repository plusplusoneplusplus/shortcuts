import { describe, it, expect } from 'vitest';
import {
    classifyPaperLink,
} from '../../../src/react/features/notes/editor/extensions/paperLink';

describe('classifyPaperLink', () => {
    it('recognizes any URL whose path ends in .pdf', () => {
        const info = classifyPaperLink('https://example.com/papers/integration.pdf');
        expect(info).not.toBeNull();
        expect(info?.kind).toBe('pdf');
        // Tolerant of query/fragment.
        expect(classifyPaperLink('https://example.com/doc.pdf?dl=1#page=2')).not.toBeNull();
    });

    it('trims surrounding whitespace before classifying', () => {
        const info = classifyPaperLink('  https://example.com/paper.pdf  ');
        expect(info?.kind).toBe('pdf');
        expect(info?.href).toBe('https://example.com/paper.pdf');
    });

    it('does NOT match YouTube URLs', () => {
        expect(classifyPaperLink('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBeNull();
        expect(classifyPaperLink('https://youtu.be/dQw4w9WgXcQ')).toBeNull();
    });

    it('does NOT match embeddable map URLs', () => {
        expect(classifyPaperLink('https://www.google.com/maps/place/Eiffel+Tower')).toBeNull();
    });

    it('does NOT match arXiv abstract pages or plain non-paper links', () => {
        expect(classifyPaperLink('https://arxiv.org/abs/2104.04473')).toBeNull();
        expect(classifyPaperLink('https://example.com/article')).toBeNull();
        expect(classifyPaperLink('https://example.com/pdf/2104.04473')).toBeNull(); // no .pdf ext
        expect(classifyPaperLink('2104.04473')).toBeNull(); // bare id, no host
    });

    it('rejects empty / non-string input', () => {
        expect(classifyPaperLink('')).toBeNull();
        expect(classifyPaperLink('   ')).toBeNull();
        expect(classifyPaperLink(undefined)).toBeNull();
        expect(classifyPaperLink(null)).toBeNull();
        expect(classifyPaperLink(42)).toBeNull();
        expect(classifyPaperLink({})).toBeNull();
    });
});
