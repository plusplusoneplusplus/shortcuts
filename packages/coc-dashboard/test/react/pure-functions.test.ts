import { describe, it, expect } from 'vitest';
import { getFileName } from '../../src/react/App';

describe('getFileName', () => {
    it('extracts filename from a Unix-style path', () => {
        expect(getFileName('/home/user/project/file.ts')).toBe('file.ts');
    });

    it('extracts filename from a Windows-style path (backslashes)', () => {
        expect(getFileName('C:\\Users\\user\\project\\file.ts')).toBe('file.ts');
    });

    it('extracts filename from a mixed-separator path', () => {
        expect(getFileName('C:\\Users/user\\file.ts')).toBe('file.ts');
    });

    it('returns bare filename unchanged', () => {
        expect(getFileName('file.ts')).toBe('file.ts');
    });

    it('returns the path itself when result would be empty (trailing separator)', () => {
        expect(getFileName('dir/')).toBe('dir/');
    });

    it('handles empty string by returning empty string', () => {
        expect(getFileName('')).toBe('');
    });
});
