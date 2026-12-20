import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PAGE_TURNS } from '../src/history-paging';
import { PAGE_TURNS as rootPageTurns } from '../src';

describe('shared browser-safe history paging contract', () => {
    it('exports one fixed page size through the public package subpath and root', async () => {
        const shared = await import('@plusplusoneplusplus/coc-shared/history-paging');
        expect(PAGE_TURNS).toBe(30);
        expect(shared.PAGE_TURNS).toBe(PAGE_TURNS);
        expect(rootPageTurns).toBe(PAGE_TURNS);
    });

    it('keeps the shared subpath independent of workflow runtime dependencies', () => {
        const source = readFileSync(new URL('../src/history-paging.ts', import.meta.url), 'utf8');
        expect(source).not.toMatch(/@plusplusoneplusplus\/(?:forge|coc-native)|\brequire\b/);
        const generated = readFileSync(new URL('../src/chat/generated-types.ts', import.meta.url), 'utf8');
        expect(generated).not.toMatch(/\bimport\b|\brequire\b/);
        const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
        expect(manifest.exports['./history-paging']).toEqual({ types: './dist/history-paging.d.ts', default: './dist/history-paging.js' });
        expect(manifest.typesVersions['*']['history-paging']).toEqual(['dist/history-paging.d.ts']);
    });
});
