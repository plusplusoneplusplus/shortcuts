/** Tests for the TypeScript reference scorer used by native ranking parity tests. */

import { describe, it, expect } from 'vitest';
import { fuzzyFileMatch, rankFuzzyMatches } from '../support/fuzzy-file-score';

describe('fuzzyFileMatch tiering', () => {
    it('puts a basename match in tier 2 and a path-only match in tier 1', () => {
        expect(fuzzyFileMatch('index', 'src/index.ts')!.tier).toBe(2);
        expect(fuzzyFileMatch('srcindex', 'src/index.ts')!.tier).toBe(1);
    });

    it('points tier-2 indices inside the basename, as one contiguous run', () => {
        const path = 'packages/forge/src/ai/prompt-builder.ts';
        const match = fuzzyFileMatch('prompt', path)!;
        expect(match.tier).toBe(2);
        const nameStart = path.lastIndexOf('/') + 1;
        expect(match.indices.every(i => i >= nameStart)).toBe(true);
        expect(match.indices).toEqual([22, 23, 24, 25, 26, 27]);
    });

    it('drops a query containing a separator to tier 1', () => {
        const match = fuzzyFileMatch('explorer/quick', 'src/explorer/quick-open.ts')!;
        expect(match.tier).toBe(1);
        expect(match.indices.map(i => 'src/explorer/quick-open.ts'[i]).join('')).toBe('explorer/quick');
    });
});

describe('rankFuzzyMatches', () => {
    it('breaks ties on scored target length, then path length', () => {
        // Every one of these is a tier-2 match with the same quality, so the
        // whole ordering comes from the tie-breaks.
        const paths = [
            'packages/coc-agent/src/seeds/prompts.ts',
            'packages/forge/src/ai/prompt-builder.ts',
            'packages/forge/src/ai/prompts.ts',
            'src/prompts.test.ts',
        ];
        const ranked = rankFuzzyMatches('prompt', paths, 10);
        expect(new Set(ranked.map(m => m.score)).size).toBe(1);
        expect(ranked.map(m => m.path)).toEqual([
            'packages/forge/src/ai/prompts.ts',
            'packages/coc-agent/src/seeds/prompts.ts',
            'src/prompts.test.ts',
            'packages/forge/src/ai/prompt-builder.ts',
        ]);
    });

    it('ranks the reported prompt regression filenames first', () => {
        // `command-types.ts` used to tie `prompt-builder.ts` on path length,
        // and `wipe-data.ts` used to outrank an exact filename prefix match.
        const paths = [
            'packages/coc-agent/src/seeds/prompts.ts',
            'packages/forge/src/ai/command-types.ts',
            'packages/forge/src/ai/prompt-builder.ts',
            'packages/coc/src/commands/wipe-data.ts',
            'packages/forge/src/utils/prompt-resolver.ts',
        ];
        const ranked = rankFuzzyMatches('prompt', paths, 10).map(m => m.path);
        expect(ranked.slice(0, 3)).toEqual([
            'packages/coc-agent/src/seeds/prompts.ts',
            'packages/forge/src/ai/prompt-builder.ts',
            'packages/forge/src/utils/prompt-resolver.ts',
        ]);
        expect(ranked.slice(3).sort()).toEqual([
            'packages/coc/src/commands/wipe-data.ts',
            'packages/forge/src/ai/command-types.ts',
        ]);
    });

    it('ranks a shallower copy of the same file first', () => {
        // Was a score comparison: length is a tie-break now, not a term.
        const paths = ['very/deep/path/to/some/index.ts', 'index.ts'];
        expect(rankFuzzyMatches('idx', paths, 10).map(m => m.path)).toEqual([
            'index.ts',
            'very/deep/path/to/some/index.ts',
        ]);
    });

    it('ranks every basename match above every path-only match', () => {
        const paths = [
            'p/r/o/m/p/t/deeply-nested-elsewhere.ts',
            'src/prompts.ts',
            'packages/coc/src/commands/wipe-data.ts',
            'src/prompt-builder.ts',
        ];
        const ranked = rankFuzzyMatches('prompt', paths, 10).map(m => m.path);
        const nameMatches = ranked.filter(p => fuzzyFileMatch('prompt', p)!.tier === 2);
        const pathMatches = ranked.filter(p => fuzzyFileMatch('prompt', p)!.tier === 1);
        expect(nameMatches).toHaveLength(2);
        expect(pathMatches.length).toBeGreaterThan(0);
        // No query, however many consecutive path characters it hits, can invert this.
        expect(ranked.slice(0, nameMatches.length).sort()).toEqual(nameMatches.sort());
    });
});
