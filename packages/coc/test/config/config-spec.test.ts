/**
 * Spec-wide contracts for CONFIG_SPEC — the single declaration of every config
 * setting. Types, DEFAULT_CONFIG, the zod schema, the admin registry and the
 * file-only leaf lists are all derived from it; these tests pin the derivation.
 */

import { describe, it, expect } from 'vitest';
import { CONFIG_SPEC } from '../../src/config/config-spec';
import { buildSpecDefaults, enumOf, flattenSpec, num } from '../../src/config/setting-spec';
import { ADMIN_SETTING_DEFINITIONS, getConfigValueAtPath } from '../../src/config/admin-setting-definitions';
import { FILE_ONLY_NAMESPACE_LEAVES, FILE_ONLY_TOP_LEVEL_LEAVES } from '../../src/config/namespace-registry';
import { CLIConfigSchema } from '../../src/config/schema';
import { DEFAULT_CONFIG } from '../../src/config';

const LEAVES = flattenSpec(CONFIG_SPEC);

function configWith(key: string, value: unknown): Record<string, unknown> {
    const root: Record<string, unknown> = {};
    const segments = key.split('.');
    let current = root;
    for (const segment of segments.slice(0, -1)) {
        current[segment] = {};
        current = current[segment] as Record<string, unknown>;
    }
    current[segments[segments.length - 1]] = value;
    return root;
}

describe('CONFIG_SPEC derivation', () => {
    it('partitions every leaf into admin, generic file-only, or custom-merged', () => {
        const admin = LEAVES.filter(({ leaf }) => leaf.runtime !== undefined).map(({ key }) => key);
        const fileOnly = LEAVES.filter(({ leaf }) => leaf.runtime === undefined && !leaf.customMerge).map(({ key }) => key);
        expect(ADMIN_SETTING_DEFINITIONS.map(def => def.key)).toEqual(admin);
        expect([...FILE_ONLY_TOP_LEVEL_LEAVES, ...FILE_ONLY_NAMESPACE_LEAVES].map(leaf => leaf.key).sort()).toEqual([...fileOnly].sort());
        expect(FILE_ONLY_TOP_LEVEL_LEAVES.every(leaf => !leaf.key.includes('.'))).toBe(true);
        expect(FILE_ONLY_NAMESPACE_LEAVES.every(leaf => leaf.key.includes('.'))).toBe(true);
        // Structural sections keep their hand-written merges.
        const customMerged = LEAVES.filter(({ leaf }) => leaf.runtime === undefined && leaf.customMerge).map(({ key }) => key);
        expect(customMerged).toEqual(expect.arrayContaining(['queue.historyLimit', 'models.providers', 'logging', 'store.backend']));
    });

    it('gives every admin custom leaf a validate function', () => {
        for (const def of ADMIN_SETTING_DEFINITIONS) {
            if (def.value.kind === 'custom') {
                expect(typeof def.value.validate, def.key).toBe('function');
            }
        }
    });

    it('keeps the admin definition shape free of file-only flags', () => {
        for (const def of ADMIN_SETTING_DEFINITIONS) {
            expect('sourceTracked' in def, def.key).toBe(false);
        }
    });
});

describe('DEFAULT_CONFIG from the spec', () => {
    it.each(LEAVES.map(({ key, leaf }) => [key, leaf] as const))('%s resolves to its declared default', (key, leaf) => {
        expect(getConfigValueAtPath(DEFAULT_CONFIG, key)).toEqual(leaf.default);
    });

    it('omits sections that hold no default', () => {
        expect(DEFAULT_CONFIG.queue).toBeUndefined();
        expect(DEFAULT_CONFIG.models).toBeUndefined();
        expect(DEFAULT_CONFIG.logging).toBeUndefined();
        expect('queue' in DEFAULT_CONFIG).toBe(false);
    });

    it('keeps generic file-only leaves without a default present-as-undefined inside their section', () => {
        expect('model' in DEFAULT_CONFIG.memoryPromotion).toBe(true);
        expect('model' in DEFAULT_CONFIG.memoryPromotion.aiNormalization).toBe(true);
        // Top-level and admin leaves without a default stay absent.
        expect('mcpConfig' in DEFAULT_CONFIG).toBe(false);
        expect('globalSystemPrompt' in DEFAULT_CONFIG.chat).toBe(false);
    });

    it('copies structured defaults so the spec cannot be mutated through a resolved config', () => {
        const built = buildSpecDefaults(CONFIG_SPEC) as typeof DEFAULT_CONFIG;
        expect(built.skills.defaultSkills).toEqual(CONFIG_SPEC.skills.defaultSkills.default);
        expect(built.skills.defaultSkills).not.toBe(CONFIG_SPEC.skills.defaultSkills.default);
        built.skills.defaultSkills.push('mutated');
        expect(CONFIG_SPEC.skills.defaultSkills.default).not.toContain('mutated');
    });

    it('is accepted by the generated file schema', () => {
        expect(() => CLIConfigSchema.parse(DEFAULT_CONFIG)).not.toThrow();
    });
});

describe('generated file schema for non-admin leaves', () => {
    const invalidByKind: Record<string, unknown> = { boolean: 'yes', string: 42, number: 'many', enum: 'not-an-option' };
    const probes = LEAVES.filter(({ leaf }) => leaf.runtime === undefined && leaf.value.kind in invalidByKind);

    it.each(probes.map(({ key, leaf }) => [key, leaf.value.kind] as const))('%s (%s) rejects a wrong-typed value', (key, kind) => {
        expect(CLIConfigSchema.safeParse(configWith(key, invalidByKind[kind])).success).toBe(false);
    });

    it('keeps the numeric bounds declared on the leaf', () => {
        expect(CLIConfigSchema.safeParse(configWith('serve.port', 65536)).success).toBe(false);
        expect(CLIConfigSchema.safeParse(configWith('serve.port', 8080)).success).toBe(true);
        expect(CLIConfigSchema.safeParse(configWith('queue.quotaAutoPause.threshold', 1.5)).success).toBe(false);
        expect(CLIConfigSchema.safeParse(configWith('queue.restartPickupDelayMs', -1)).success).toBe(false);
    });

    it('validates custom file-only leaves with their registered schema', () => {
        expect(CLIConfigSchema.safeParse(configWith('skills.defaultSkills', [1])).success).toBe(false);
        expect(CLIConfigSchema.safeParse(configWith('skills.defaultSkills', ['todo'])).success).toBe(true);
        expect(CLIConfigSchema.safeParse(configWith('kusto.azureCli.tenant', 'not-a-guid')).success).toBe(false);
        expect(CLIConfigSchema.safeParse(configWith('logging', { level: 'loud' })).success).toBe(false);
        // Historically unvalidated structures stay accepted.
        expect(CLIConfigSchema.safeParse(configWith('models.providers', { copilot: { anything: true } })).success).toBe(true);
    });
});

describe('leaf helpers', () => {
    it('enumOf only sets nullable/message when given', () => {
        expect(enumOf({ values: ['a', 'b'], default: 'a' }).value).toEqual({ kind: 'enum', values: ['a', 'b'] });
        expect(enumOf({ values: ['a'], default: undefined, nullable: true, message: 'm' }).value)
            .toEqual({ kind: 'enum', values: ['a'], nullable: true, message: 'm' });
    });

    it('num moves numeric constraints into the value spec and keeps the other flags', () => {
        const leaf = num({ integer: true, gt: 0, max: 9, default: 3, sourceTracked: false });
        expect(leaf.value).toEqual({ kind: 'number', integer: true, gt: 0, max: 9 });
        expect(leaf.default).toBe(3);
        expect(leaf.sourceTracked).toBe(false);
        expect('integer' in leaf).toBe(false);
    });
});
