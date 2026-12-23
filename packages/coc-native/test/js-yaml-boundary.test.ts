/**
 * What crosses for `loadYaml` and `dumpYaml`: values JSON cannot hold, shared
 * and self-containing collections, and js-yaml's error text. The loader's
 * rules are pinned in `rust/core/tests/js_yaml_load.rs`.
 */

import { describe, expect, it } from 'vitest';
import { dumpYaml, loadYaml } from '../src/js-yaml';

describe('loadYaml', () => {
    it('answers undefined for an empty text and null for an empty document', () => {
        expect(loadYaml('')).toBeUndefined();
        expect(loadYaml('# only a comment')).toBeNull();
    });

    it('builds dates, bytes and numbers JSON has no spelling for', () => {
        expect(loadYaml('[2026-01-02T03:04:05Z, .inf, .nan, -0.0, !!binary QUI=]')).toEqual([
            new Date('2026-01-02T03:04:05Z'), Infinity, NaN, -0, new Uint8Array([0x41, 0x42]),
        ]);
    });

    it('keeps an alias the same object as its anchor', () => {
        const shared = loadYaml('a: &x {b: 1}\nc: *x') as { a: object; c: object };
        expect(shared.c).toBe(shared.a);
        const loop = loadYaml('&a [1, *a]') as unknown[];
        expect(loop[1]).toBe(loop);
    });

    it('lists keys as written and stores __proto__ as an ordinary key', () => {
        const value = loadYaml('b: 1\n__proto__: {polluted: true}\na: 2') as Record<string, unknown>;
        expect(Object.keys(value)).toEqual(['b', '__proto__', 'a']);
        expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
        expect(value.polluted).toBeUndefined();
    });

    it('throws a YAMLException with the place and the lines around it', () => {
        expect(() => loadYaml('a: 1\na: 2')).toThrow(expect.objectContaining({
            name: 'YAMLException',
            message: 'duplicated mapping key (2:1)\n\n 1 | a: 1\n 2 | a: 2\n-----^',
        }));
    });
});

describe('dumpYaml', () => {
    it('drops undefined fields and folds at 80 unless told otherwise', () => {
        const long = 'word '.repeat(30).trim();
        expect(dumpYaml({ a: undefined, b: 'yes' })).toBe("b: 'yes'\n");
        expect(dumpYaml({ long })).toMatch(/^long: >-\n/);
        expect(dumpYaml({ long }, { lineWidth: -1 })).toBe(`long: ${long}\n`);
    });
});
