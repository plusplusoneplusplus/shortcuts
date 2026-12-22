/**
 * Tests for CodeEditor helpers: getMonacoLanguage, COMPACT_EDITOR_OPTIONS
 */

import { describe, expect, it } from 'vitest';
import { vi } from 'vitest';
import { getMonacoLanguage, revealEditorLine, buildHighlightDecorations, EDITOR_HIGHLIGHT_CLASS } from '../src/index';

describe('getMonacoLanguage', () => {
    it('maps TypeScript extensions', () => {
        expect(getMonacoLanguage('app.ts')).toBe('typescript');
        expect(getMonacoLanguage('Component.tsx')).toBe('typescript');
    });

    it('maps Python source, stub, and windowed-script extensions', () => {
        expect(getMonacoLanguage('main.py')).toBe('python');
        expect(getMonacoLanguage('types.pyi')).toBe('python');
        expect(getMonacoLanguage('app.pyw')).toBe('python');
    });

    it('does not treat notebooks as live Python documents', () => {
        expect(getMonacoLanguage('analysis.ipynb')).toBe('plaintext');
    });

    it('maps PowerShell scripts, modules, and manifests', () => {
        expect(getMonacoLanguage('build.ps1')).toBe('powershell');
        expect(getMonacoLanguage('Tools.psm1')).toBe('powershell');
        expect(getMonacoLanguage('Tools.PSD1')).toBe('powershell');
    });

    it('maps C/C++ variants', () => {
        expect(getMonacoLanguage('main.c')).toBe('c');
        expect(getMonacoLanguage('objc.m')).toBe('c');
        expect(getMonacoLanguage('header.h')).toBe('cpp');
        expect(getMonacoLanguage('main.cpp')).toBe('cpp');
        expect(getMonacoLanguage('main.cc')).toBe('cpp');
        expect(getMonacoLanguage('main.cxx')).toBe('cpp');
        expect(getMonacoLanguage('main.c++')).toBe('cpp');
        expect(getMonacoLanguage('header.hh')).toBe('cpp');
        expect(getMonacoLanguage('header.hpp')).toBe('cpp');
        expect(getMonacoLanguage('header.hxx')).toBe('cpp');
        expect(getMonacoLanguage('header.h++')).toBe('cpp');
        expect(getMonacoLanguage('inline.inl')).toBe('cpp');
        expect(getMonacoLanguage('template.ipp')).toBe('cpp');
        expect(getMonacoLanguage('kernel.cu')).toBe('cpp');
        expect(getMonacoLanguage('kernel.cuh')).toBe('cpp');
        expect(getMonacoLanguage('objc.mm')).toBe('cpp');
    });

    it('maps C# source, scripts, and Cake builds', () => {
        expect(getMonacoLanguage('Program.cs')).toBe('csharp');
        expect(getMonacoLanguage('setup.csx')).toBe('csharp');
        expect(getMonacoLanguage('build.cake')).toBe('csharp');
    });

    it('maps Dockerfile', () => {
        expect(getMonacoLanguage('Dockerfile')).toBe('dockerfile');
    });

    it('returns plaintext for unknown extensions', () => {
        expect(getMonacoLanguage('file.xyz')).toBe('plaintext');
        expect(getMonacoLanguage('file.unknown')).toBe('plaintext');
    });

    it('returns plaintext for files without extension', () => {
        expect(getMonacoLanguage('LICENSE')).toBe('plaintext');
    });

    it('maps Makefile', () => {
        expect(getMonacoLanguage('Makefile')).toBe('makefile');
    });
});

describe('revealEditorLine', () => {
    function fakeEditor() {
        return {
            revealLineInCenter: vi.fn(),
            setPosition: vi.fn(),
            setSelection: vi.fn(),
        };
    }

    it('centres the line and places the cursor on it', () => {
        const editor = fakeEditor();
        revealEditorLine(editor, 17);
        expect(editor.revealLineInCenter).toHaveBeenCalledWith(17);
        expect(editor.setPosition).toHaveBeenCalledWith({ lineNumber: 17, column: 1 });
        expect(editor.setSelection).toHaveBeenCalledWith({
            startLineNumber: 17, startColumn: 1, endLineNumber: 17, endColumn: 1,
        });
    });

    it('puts the cursor on the exact column a navigation named', () => {
        const editor = fakeEditor();
        revealEditorLine(editor, 12, 17);
        expect(editor.revealLineInCenter).toHaveBeenCalledWith(12);
        expect(editor.setPosition).toHaveBeenCalledWith({ lineNumber: 12, column: 17 });
        expect(editor.setSelection).toHaveBeenCalledWith({
            startLineNumber: 12, startColumn: 17, endLineNumber: 12, endColumn: 17,
        });
    });

    it('falls back to the start of the line for an unusable column', () => {
        const editor = fakeEditor();
        revealEditorLine(editor, 12, 0);
        revealEditorLine(editor, 12, Number.NaN);
        for (const call of editor.setPosition.mock.calls) {
            expect(call[0]).toEqual({ lineNumber: 12, column: 1 });
        }
        expect(editor.setPosition).toHaveBeenCalledTimes(2);
    });

    it('ignores a line number below one — Monaco lines are one-based', () => {
        const editor = fakeEditor();
        revealEditorLine(editor, 0);
        revealEditorLine(editor, -3);
        expect(editor.revealLineInCenter).not.toHaveBeenCalled();
    });

    it('ignores a non-finite line rather than throwing inside the editor', () => {
        const editor = fakeEditor();
        revealEditorLine(editor, Number.NaN);
        revealEditorLine(editor, Number.POSITIVE_INFINITY);
        expect(editor.revealLineInCenter).not.toHaveBeenCalled();
    });
});


describe('buildHighlightDecorations', () => {
    it('returns no decorations when there is no range', () => {
        expect(buildHighlightDecorations(null)).toEqual([]);
        expect(buildHighlightDecorations(undefined)).toEqual([]);
    });

    it('highlights a single whole line when start === end', () => {
        expect(buildHighlightDecorations({ start: 12, end: 12 })).toEqual([{
            range: { startLineNumber: 12, startColumn: 1, endLineNumber: 12, endColumn: 1 },
            options: { isWholeLine: true, className: EDITOR_HIGHLIGHT_CLASS },
        }]);
    });

    it('highlights an inclusive multi-line range', () => {
        const [decoration] = buildHighlightDecorations({ start: 71, end: 78 });
        expect(decoration.range).toEqual({
            startLineNumber: 71, startColumn: 1, endLineNumber: 78, endColumn: 1,
        });
        expect(decoration.options.isWholeLine).toBe(true);
    });

    it('collapses an end before the start down to a single line', () => {
        const [decoration] = buildHighlightDecorations({ start: 9, end: 4 });
        expect(decoration.range.endLineNumber).toBe(9);
    });

    it('ignores a start below one — Monaco lines are one-based', () => {
        expect(buildHighlightDecorations({ start: 0, end: 3 })).toEqual([]);
        expect(buildHighlightDecorations({ start: Number.NaN, end: 3 })).toEqual([]);
    });
});
