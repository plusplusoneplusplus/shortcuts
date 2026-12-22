/**
 * Tests for EnqueueDialog key-uniqueness fixes.
 *
 * Covers:
 *  - flattenFolders producing duplicate values (root folders)
 */

import { describe, it, expect } from 'vitest';
import { flattenFolders } from '../../../src/react/queue/EnqueueDialog';

/* ------------------------------------------------------------------ */
/*  flattenFolders                                                     */
/* ------------------------------------------------------------------ */

describe('flattenFolders', () => {
    it('produces value="" for root node', () => {
        const tree = { relativePath: '', name: 'root', children: [] };
        const result = flattenFolders(tree);
        expect(result).toEqual([{ label: '(root)', value: '' }]);
    });

    it('flattens nested tree with indentation', () => {
        const tree = {
            relativePath: '',
            name: 'root',
            children: [
                { relativePath: 'src', name: 'src', children: [
                    { relativePath: 'src/utils', name: 'utils', children: [] },
                ] },
            ],
        };
        const result = flattenFolders(tree);
        expect(result).toHaveLength(3);
        expect(result[0]).toEqual({ label: '(root)', value: '' });
        expect(result[1].value).toBe('src');
        expect(result[2].value).toBe('src/utils');
    });

    it('skips nodes without relativePath', () => {
        const tree = { name: 'virtual', children: [
            { relativePath: 'a', name: 'a', children: [] },
        ] };
        const result = flattenFolders(tree);
        expect(result).toHaveLength(1);
        expect(result[0].value).toBe('a');
        expect(result[0].label).toContain('a');
    });

    it('handles empty children array', () => {
        const tree = { relativePath: 'pkg', name: 'pkg', children: [] };
        expect(flattenFolders(tree)).toHaveLength(1);
    });

    it('handles missing children property', () => {
        const tree = { relativePath: 'pkg', name: 'pkg' };
        expect(flattenFolders(tree)).toHaveLength(1);
    });
});

/* ------------------------------------------------------------------ */
/*  Model dedup logic (mirrors EnqueueDialog L59-63)                   */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/*  React key uniqueness — render selects with edge-case data          */
/* ------------------------------------------------------------------ */
