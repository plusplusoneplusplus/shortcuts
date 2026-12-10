/**
 * Generic contract tests for the unified admin setting registry.
 *
 * Every definition in ADMIN_SETTING_DEFINITIONS is verified end-to-end:
 * DEFAULT_CONFIG consistency, file-schema validation, admin validate/apply,
 * resolved-config merge, source-key tracking, runtime feature flags, and
 * Features-card UI metadata. Adding a new setting to the registry gets this
 * coverage automatically — no per-setting test is required for the standard
 * contract.
 */

import { describe, it, expect } from 'vitest';
import {
    ADMIN_SETTING_DEFINITIONS,
    ADMIN_SETTING_KEYS,
    FEATURE_CARD_GROUPS,
    NAMESPACED_ADMIN_SETTING_KEYS,
    getConfigValueAtPath,
    setConfigValueAtPath,
    getAdminSettingDefinition,
    getFeatureCardSettings,
    getFeatureSettingTab,
    FEATURE_SETTING_TABS,
    type FeatureSettingTab,
    readAdminSettingValue,
    buildRuntimeFeatureFlags,
    validateAdminSettingValue,
    applyAdminSettingValue,
    type AdminSettingDefinition,
} from '../../src/config/admin-setting-definitions';
import { ADMIN_EDITABLE_KEYS } from '../../src/server/admin/admin-config-fields';
import { CLIConfigSchema } from '../../src/config/schema';
import { CONFIG_SOURCE_KEYS, DEFAULT_CONFIG, mergeConfig, type CLIConfig } from '../../src/config';
import { getNamespaceFieldSource } from '../../src/config/namespace-registry';
import { buildRuntimeFeatures } from '../../src/server/config/runtime-config-handler';

// ── per-kind sample helpers ───────────────────────────────────────────────────

/** A value that must pass validation for this definition. */
function sortRowsByKey<T extends readonly unknown[]>(rows: T[]): T[] {
    return [...rows].sort((a, b) => String(a[0]).localeCompare(String(b[0])));
}

function validSample(def: AdminSettingDefinition): unknown {
    const spec = def.value;
    switch (spec.kind) {
        case 'boolean':
            return true;
        case 'string':
            return 'sample';
        case 'number':
            if (typeof def.default === 'number') return def.default;
            return (spec.min ?? (spec.gt !== undefined ? spec.gt + 1 : 1));
        case 'enum':
            return spec.values[0];
        case 'custom':
            return def.default;
    }
}

/** A valid value that differs from the resolved default (for merge tests). */
function alternateValidValue(def: AdminSettingDefinition): unknown {
    const spec = def.value;
    switch (spec.kind) {
        case 'boolean':
            return def.default !== true;
        case 'string':
            return 'alternate';
        case 'enum':
            return spec.values.find(v => v !== def.default) ?? spec.values[0];
        case 'number': {
            const base = typeof def.default === 'number' ? def.default : (spec.min ?? 1);
            const candidate = spec.max !== undefined && base + 1 > spec.max ? base - 1 : base + 1;
            return candidate;
        }
        case 'custom':
            return undefined;
    }
}

/** A value that must FAIL validation for this definition. */
function invalidProbe(def: AdminSettingDefinition): unknown {
    switch (def.value.kind) {
        case 'boolean': return 'not-a-boolean';
        case 'string': return 12345;
        case 'number': return 'not-a-number';
        case 'enum': return '__not_a_valid_enum_value__';
        case 'custom': return 42;
    }
}

function nestedConfigWith(key: string, value: unknown): CLIConfig {
    const config: Record<string, unknown> = {};
    if (key === 'features.teamsOutboundCompliance' && value === true) {
        config.teamsOutboundCompliance = { prompt: 'Allow only compliant outbound text.' };
    }
    if (key === 'features.teamsReactionDelegation' && value === true) {
        config.teamsReactionDelegation = { workspaceId: 'workspace-fixture', dispatcherSkill: 'dispatcher-fixture' };
    }
    setConfigValueAtPath(config, key, value);
    return config as CLIConfig;
}

// ── registry integrity ────────────────────────────────────────────────────────

describe('admin setting registry integrity', () => {
    it('has unique keys', () => {
        const seen = new Set<string>();
        for (const key of ADMIN_SETTING_KEYS) {
            expect(seen.has(key), `duplicate key: ${key}`).toBe(false);
            seen.add(key);
        }
    });

    it('has no availability setting for Notes or the panel Settings tab', () => {
        const keys = ADMIN_SETTING_DEFINITIONS.map(d => d.key);
        expect(keys).not.toContain('notes.enabled');
        expect(keys).not.toContain('features.panelSettings');
        expect(ADMIN_EDITABLE_KEYS).not.toContain('notes.enabled');
        expect(ADMIN_EDITABLE_KEYS).not.toContain('features.panelSettings');
        const flags = ADMIN_SETTING_DEFINITIONS.map(d => d.runtimeFlag);
        expect(flags).not.toContain('notesEnabled');
        expect(flags).not.toContain('panelSettingsEnabled');
    });

    it('has unique runtime flags', () => {
        const seen = new Set<string>();
        for (const def of ADMIN_SETTING_DEFINITIONS) {
            if (!def.runtimeFlag) continue;
            expect(seen.has(def.runtimeFlag), `duplicate runtimeFlag: ${def.runtimeFlag}`).toBe(false);
            seen.add(def.runtimeFlag);
        }
    });

    it('derives ADMIN_EDITABLE_KEYS 1:1 from the registry', () => {
        expect([...ADMIN_EDITABLE_KEYS]).toEqual([...ADMIN_SETTING_KEYS]);
    });

    it('tracks every setting in CONFIG_SOURCE_KEYS', () => {
        for (const key of ADMIN_SETTING_KEYS) {
            expect(CONFIG_SOURCE_KEYS, `untracked key: ${key}`).toContain(key);
        }
    });

    it('namespaced keys are exactly the dotted keys', () => {
        expect([...NAMESPACED_ADMIN_SETTING_KEYS]).toEqual(ADMIN_SETTING_KEYS.filter(k => k.includes('.')));
    });
});

// ── DEFAULT_CONFIG consistency ────────────────────────────────────────────────

describe('registry defaults match DEFAULT_CONFIG', () => {
    for (const def of ADMIN_SETTING_DEFINITIONS) {
        it(`'${def.key}' default matches DEFAULT_CONFIG`, () => {
            expect(getConfigValueAtPath(DEFAULT_CONFIG, def.key)).toEqual(def.default);
        });
    }
});

// ── file schema (generated from the registry) ─────────────────────────────────

describe('config file schema covers every setting', () => {
    for (const def of ADMIN_SETTING_DEFINITIONS) {
        if (def.default !== undefined) {
            it(`'${def.key}' accepts its default value`, () => {
                expect(() => CLIConfigSchema.parse(nestedConfigWith(def.key, def.default))).not.toThrow();
            });
        }

        it(`'${def.key}' accepts a valid sample`, () => {
            const sample = validSample(def);
            if (sample === undefined) return;
            expect(() => CLIConfigSchema.parse(nestedConfigWith(def.key, sample))).not.toThrow();
        });

        if (def.value.kind !== 'custom' && def.value.kind !== 'string') {
            it(`'${def.key}' rejects an invalid value`, () => {
                expect(() => CLIConfigSchema.parse(nestedConfigWith(def.key, invalidProbe(def)))).toThrow();
            });
        }
    }
});

// ── admin API validation + apply ──────────────────────────────────────────────

describe('admin validate/apply round-trip', () => {
    for (const def of ADMIN_SETTING_DEFINITIONS) {
        it(`'${def.key}' accepts a valid value and rejects an invalid one`, () => {
            expect(validateAdminSettingValue(def, validSample(def))).toBeUndefined();
            expect(typeof validateAdminSettingValue(def, invalidProbe(def))).toBe('string');
        });

        it(`'${def.key}' apply() writes the value at the key path`, () => {
            const config: CLIConfig = {};
            const sample = validSample(def);
            applyAdminSettingValue(config, def, sample);
            expect(getConfigValueAtPath(config, def.key)).toEqual(sample);
        });

        const spec = def.value;
        if ((spec.kind === 'number' || spec.kind === 'string') && spec.nullable) {
            it(`'${def.key}' accepts null and apply(null) clears the stored value`, () => {
                expect(validateAdminSettingValue(def, null)).toBeUndefined();
                const config: CLIConfig = {};
                applyAdminSettingValue(config, def, validSample(def));
                applyAdminSettingValue(config, def, null);
                expect(getConfigValueAtPath(config, def.key)).toBeUndefined();
            });
        }
    }
});

// ── resolved config merge ─────────────────────────────────────────────────────

describe('resolved config merge honors file overrides', () => {
    describe.each([
        'railManualRefresh', 'railStatusActions',
        'sentinelNextSteps', 'sentinelTargetAutocomplete', 'sentinelAdditionalInstructions',
        'sentinelTodoDependencies', 'sentinelTodoCategories', 'sentinelTodoDateTimeTriggers',
        'sentinelPrOutcomeWake', 'sentinelFollowUpResults', 'sentinelRemoteResults',
        'sentinelTodoExternalReferences', 'sentinelTodoInlineNotes', 'sentinelTodoScrubber', 'sentinelTodoJobs',
    ] as const)('%s default-on contract', feature => {
        const key = `features.${feature}`;
        const flag = `${feature}Enabled`;
        const def = ADMIN_SETTING_DEFINITIONS.find(d => d.key === key)!;

        it.each([{}, { features: {} }])('enables an absent setting consistently (%j)', config => {
            const resolved = mergeConfig(DEFAULT_CONFIG, config);
            expect(resolved.features[feature]).toBe(true);
            expect(readAdminSettingValue(def, config)).toBe(true);
            expect(buildRuntimeFeatureFlags(config)[flag]).toBe(true);
            expect(buildRuntimeFeatures(resolved)[flag]).toBe(true);
        });

        it.each([false, true])('preserves an explicit saved value consistently (%s)', value => {
            const config = nestedConfigWith(key, value);
            const resolved = mergeConfig(DEFAULT_CONFIG, config);
            expect(resolved.features[feature]).toBe(value);
            expect(readAdminSettingValue(def, config)).toBe(value);
            expect(buildRuntimeFeatureFlags(config)[flag]).toBe(value);
            expect(buildRuntimeFeatures(resolved)[flag]).toBe(value);
            expect(getNamespaceFieldSource(key, config)).toBe('file');
            // An unrelated override must not erase a saved opt-out.
            expect(getConfigValueAtPath(mergeConfig(resolved, { features: { sentinelResultCards: false } }), key)).toBe(value);
        });
    });

    it('keeps bot identification disabled independently of Teams relay features', () => {
        expect(DEFAULT_CONFIG.features.botManagedConversations).toBe(false);
        expect(buildRuntimeFeatureFlags({}).botManagedConversationsEnabled).toBe(false);
        expect(mergeConfig(DEFAULT_CONFIG, {
            features: { teamsAiAnswerRelay: true, teamsBridgeObservability: true, teamsMessageReaction: true },
        }).features.botManagedConversations).toBe(false);
        const enabled = mergeConfig(DEFAULT_CONFIG, { features: { botManagedConversations: true } });
        expect(enabled.features.botManagedConversations).toBe(true);
        expect(buildRuntimeFeatures(enabled).botManagedConversationsEnabled).toBe(true);
        expect(enabled.features.teamsAiAnswerRelay).toBe(true);
    });

    it('defaults Teams answer relay on while preserving the explicit opt-out independently of other features', () => {
        expect(DEFAULT_CONFIG.features.teamsAiAnswerRelay).toBe(true);
        expect(mergeConfig(DEFAULT_CONFIG, {
            features: { teamsBridgeObservability: true },
        }).features.teamsAiAnswerRelay).toBe(true);
        expect(mergeConfig(DEFAULT_CONFIG, {
            features: { teamsAiAnswerRelay: true },
        }).features.teamsBridgeObservability).toBe(false);
        expect(mergeConfig(DEFAULT_CONFIG, {
            features: { teamsAiAnswerRelay: false },
        }).features.teamsAiAnswerRelay).toBe(false);
        for (const config of [{}, { features: {} }, { features: { teamsAiAnswerRelay: false } }]) {
            const expected = config.features?.teamsAiAnswerRelay !== false;
            const parsed = CLIConfigSchema.parse(config);
            expect(mergeConfig(DEFAULT_CONFIG, parsed).features.teamsAiAnswerRelay).toBe(expected);
            expect(buildRuntimeFeatureFlags(config).teamsAiAnswerRelayEnabled).toBe(expected);
        }
    });

    it('keeps Teams message reactions disabled independently of other Teams features', () => {
        expect(DEFAULT_CONFIG.features.teamsMessageReaction).toBe(false);
        expect(mergeConfig(DEFAULT_CONFIG, {
            features: { teamsAiAnswerRelay: true, teamsBridgeObservability: true },
        }).features.teamsMessageReaction).toBe(false);
        const enabled = mergeConfig(DEFAULT_CONFIG, {
            features: { teamsMessageReaction: true },
        });
        expect(enabled.features.teamsMessageReaction).toBe(true);
        expect(enabled.features.teamsAiAnswerRelay).toBe(true);
        expect(enabled.features.teamsBridgeObservability).toBe(false);
        expect(() => CLIConfigSchema.parse({ features: { teamsMessageReaction: 'yes' } })).toThrow();
    });

    it('with no override, every setting resolves to its default', () => {
        const resolved = mergeConfig(DEFAULT_CONFIG, undefined);
        for (const def of ADMIN_SETTING_DEFINITIONS) {
            expect(getConfigValueAtPath(resolved, def.key), def.key).toEqual(def.default);
        }
    });

    for (const def of ADMIN_SETTING_DEFINITIONS) {
        if (def.customMerge) continue;
        const override = alternateValidValue(def);
        if (override === undefined) continue;

        it(`'${def.key}' file value wins over the default`, () => {
            const resolved = mergeConfig(DEFAULT_CONFIG, nestedConfigWith(def.key, override));
            expect(getConfigValueAtPath(resolved, def.key)).toEqual(override);
        });
    }
});

// ── source tracking ───────────────────────────────────────────────────────────

describe('per-field source tracking', () => {
    for (const key of NAMESPACED_ADMIN_SETTING_KEYS) {
        it(`'${key}' reports 'default' without a file value and 'file' with one`, () => {
            const def = ADMIN_SETTING_DEFINITIONS.find(d => d.key === key)!;
            expect(getNamespaceFieldSource(key, {} as CLIConfig)).toBe('default');
            const sample = validSample(def);
            expect(getNamespaceFieldSource(key, nestedConfigWith(key, sample))).toBe('file');
        });
    }
});

// ── runtime feature flags ─────────────────────────────────────────────────────

describe('runtime feature flags', () => {
    it('exposes every runtimeFlag from a resolved config with its resolved value', () => {
        const flags = buildRuntimeFeatures(DEFAULT_CONFIG);
        for (const def of ADMIN_SETTING_DEFINITIONS) {
            if (!def.runtimeFlag) continue;
            expect((flags as Record<string, unknown>)[def.runtimeFlag], def.runtimeFlag).toEqual(def.default);
        }
    });

    it('includes the hand-mapped gitCommitLookupEnabled flag', () => {
        const flags = buildRuntimeFeatures(DEFAULT_CONFIG) as Record<string, unknown>;
        expect(flags.gitCommitLookupEnabled).toBe(false);
    });

    it('exposes only the unified native CLI sessions runtime flag', () => {
        const flags = buildRuntimeFeatures(DEFAULT_CONFIG) as Record<string, unknown>;
        expect(flags.nativeCliSessionsEnabled).toBe(false);
        expect(flags.nativeCopilotSessionsEnabled).toBeUndefined();
        expect(ADMIN_SETTING_DEFINITIONS.some(def => def.key === 'features.nativeCopilotSessions')).toBe(false);
    });

    it('registers browser control as live and default-off', () => {
        const def = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'browserControl.enabled')!;
        expect(def.default).toBe(false);
        expect(def.runtime).toBe('live');
        expect(def.runtimeFlag).toBe('browserControlEnabled');
        expect(DEFAULT_CONFIG.browserControl.humanTakeoverEnabled).toBe(false);
        expect(buildRuntimeFeatureFlags({}).browserHumanTakeoverEnabled).toBe(false);
        expect(buildRuntimeFeatureFlags({ browserControl: { humanTakeoverEnabled: true } }).browserHumanTakeoverEnabled).toBe(true);
        expect(buildRuntimeFeatureFlags({}).browserCursorOverlayEnabled).toBe(true);
        expect(buildRuntimeFeatureFlags({ browserControl: { cursorOverlayEnabled: false } }).browserCursorOverlayEnabled).toBe(false);
        expect(DEFAULT_CONFIG.browserControl.demoRecordingEnabled).toBe(false);
        expect(buildRuntimeFeatureFlags({}).browserDemoRecordingEnabled).toBe(false);
        expect(buildRuntimeFeatureFlags({ browserControl: { demoRecordingEnabled: true } }).browserDemoRecordingEnabled).toBe(true);
        expect(DEFAULT_CONFIG.browserControl.enabled).toBe(false);
    });

    it.each([
        ['framesEnabled', 'browserFrameControlEnabled'],
        ['richPasteEnabled', 'browserRichPasteEnabled'],
        ['backgroundEnabled', 'browserBackgroundControlEnabled'],
        ['annotationEnabled', 'browserAnnotationEnabled'],
    ] as const)('defaults browserControl.%s on while keeping saved false', (field, flag) => {
        const def = getAdminSettingDefinition(`browserControl.${field}`)!;
        expect(def.default).toBe(true);
        expect(DEFAULT_CONFIG.browserControl[field]).toBe(true);
        expect(buildRuntimeFeatureFlags({})[flag]).toBe(true);
        expect(buildRuntimeFeatureFlags({ browserControl: { enabled: true } })[flag]).toBe(true);
        expect(buildRuntimeFeatureFlags({ browserControl: { [field]: false } })[flag]).toBe(false);
        expect(readAdminSettingValue(def, { browserControl: { [field]: false } })).toBe(false);
        expect(mergeConfig(DEFAULT_CONFIG, {}).browserControl[field]).toBe(true);
        expect(mergeConfig(DEFAULT_CONFIG, { browserControl: { [field]: false } }).browserControl[field]).toBe(false);
        expect(buildRuntimeFeatureFlags({}).browserControlEnabled).toBe(false);
        expect(buildRuntimeFeatureFlags({ browserControl: { enabled: true } }).browserControlEnabled).toBe(true);
    });

    it('registers kusto.enabled as a live, default-off feature flag (AC-08)', () => {
        const def = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'kusto.enabled');
        expect(def, 'kusto.enabled must be an admin setting').toBeDefined();
        expect(def!.value).toEqual({ kind: 'boolean' });
        expect(def!.default, 'kusto.enabled must default off').toBe(false);
        expect(def!.runtime).toBe('live');
        expect(def!.runtimeFlag).toBe('kustoEnabled');
        expect((buildRuntimeFeatures(DEFAULT_CONFIG) as Record<string, unknown>).kustoEnabled).toBe(false);
        expect(buildRuntimeFeatureFlags({}).kustoEnabled).toBe(false);
    });

    it('registers LLMToolSystemOne.enabled as a live, default-on feature flag', () => {
        const def = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'LLMToolSystemOne.enabled');
        expect(def, 'LLMToolSystemOne.enabled must be an admin setting').toBeDefined();
        expect(def!.default).toBe(true);
        expect(def!.runtime).toBe('live');
        expect(def!.runtimeFlag).toBe('llmToolSystemOneEnabled');
        expect(def!.ui?.hint).toContain('referenced content is also sent to Copilot');
        expect(def!.ui?.hint).toContain('Enabled by default');
        expect(buildRuntimeFeatureFlags({}).llmToolSystemOneEnabled).toBe(true);
        expect(buildRuntimeFeatureFlags({ LLMToolSystemOne: { enabled: false } } as any).llmToolSystemOneEnabled).toBe(false);
        expect(buildRuntimeFeatureFlags({ LLMToolSystemOne: { enabled: true } } as any).llmToolSystemOneEnabled).toBe(true);
    });

    it('falls back to absentFallback ?? default for partial configs', () => {
        const flags = buildRuntimeFeatureFlags({});
        for (const def of ADMIN_SETTING_DEFINITIONS) {
            if (!def.runtimeFlag) continue;
            const expected = def.absentFallback !== undefined ? def.absentFallback : def.default;
            expect(flags[def.runtimeFlag], def.runtimeFlag).toEqual(expected);
        }
    });
});

// ── value reading (admin UI loader) ───────────────────────────────────────────

describe('readAdminSettingValue', () => {
    for (const def of ADMIN_SETTING_DEFINITIONS) {
        it(`'${def.key}' returns stored valid values and falls back otherwise`, () => {
            const sample = validSample(def);
            expect(readAdminSettingValue(def, nestedConfigWith(def.key, sample))).toEqual(sample);

            const fallback = def.absentFallback !== undefined ? def.absentFallback : def.default;
            expect(readAdminSettingValue(def, {})).toEqual(fallback);
            expect(readAdminSettingValue(def, nestedConfigWith(def.key, invalidProbe(def)))).toEqual(fallback);
        });
    }
});

// ── Features card UI metadata ─────────────────────────────────────────────────

describe('Features card UI metadata', () => {
    const uiDefs = ADMIN_SETTING_DEFINITIONS.filter(d => d.ui);

    it('omits the retired ledger setting from schema, Admin and runtime even in old configs', () => {
        expect(ADMIN_SETTING_DEFINITIONS.some(d => d.key === 'features.sentinelTodoLedger')).toBe(false);
        expect(DEFAULT_CONFIG.features).not.toHaveProperty('sentinelTodoLedger');
        for (const sentinelTodoLedger of [false, true]) {
            const parsed = CLIConfigSchema.parse({ features: { sentinelTodoLedger } });
            const config = mergeConfig(DEFAULT_CONFIG, parsed);
            expect(buildRuntimeFeatures(config)).not.toHaveProperty('sentinelTodoLedgerEnabled');
            expect(buildRuntimeFeatures(config).sentinelTodoDependenciesEnabled).toBe(true);
            expect(buildRuntimeFeatures(config).sentinelTodoScrubberEnabled).toBe(true);
        }
    });

    it('exposes the Sentinel Coda as a live, default-on toggle', () => {
        const scrubber = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'features.sentinelTodoScrubber')!;
        expect(scrubber.default).toBe(true);
        expect(scrubber.runtime).toBe('live');
        expect(scrubber.ui).toMatchObject({
            tab: 'sentinel', group: 'sentinelTodos', testId: 'toggle-sentinel-todo-scrubber-enabled',
        });
        expect(scrubber.ui?.dependsOn).toBeUndefined();
        expect(buildRuntimeFeatureFlags({}).sentinelTodoScrubberEnabled).toBe(true);
        expect(buildRuntimeFeatureFlags({}).sentinelEnabled).toBe(false);
        expect(DEFAULT_CONFIG.features.sentinelTodoScrubber).toBe(true);
        expect(buildRuntimeFeatures(DEFAULT_CONFIG).sentinelTodoScrubberEnabled).toBe(true);
        expect(buildRuntimeFeatures(mergeConfig(DEFAULT_CONFIG, {
            features: { sentinelTodoScrubber: true },
        })).sentinelTodoScrubberEnabled).toBe(true);
    });

    it('exposes Sentinel Refrains as a live, default-on feature requiring Sentinel Mode', () => {
        const jobs = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'features.sentinelTodoJobs')!;
        expect(jobs.default).toBe(true);
        expect(jobs.runtime).toBe('live');
        expect(jobs.runtimeFlag).toBe('sentinelTodoJobsEnabled');
        expect(jobs.ui).toMatchObject({
            tab: 'sentinel', group: 'sentinelTodos', badge: 'experimental',
            dependsOn: 'sentinel.enabled', testId: 'toggle-sentinel-todo-jobs-enabled',
        });
        expect(buildRuntimeFeatureFlags({}).sentinelTodoJobsEnabled).toBe(true);
        expect(DEFAULT_CONFIG.features.sentinelTodoJobs).toBe(true);
        const config = mergeConfig(DEFAULT_CONFIG, {
            sentinel: { enabled: true }, features: { sentinelTodoJobs: true },
        });
        expect(buildRuntimeFeatures(config).sentinelTodoJobsEnabled).toBe(true);
        expect(config.features.sentinelTodoScrubber).toBe(true);
    });

    it('labels Refrains, Coda and overtures while keeping their wire keys and flags', () => {
        const byKey = (key: string) => ADMIN_SETTING_DEFINITIONS.find(d => d.key === key)!;
        expect(byKey('features.sentinelTodoJobs')).toMatchObject({ runtimeFlag: 'sentinelTodoJobsEnabled', ui: { label: 'Sentinel Refrains' } });
        expect(byKey('features.sentinelTodoScrubber')).toMatchObject({ runtimeFlag: 'sentinelTodoScrubberEnabled', ui: { label: 'Sentinel Coda' } });
        expect(byKey('features.sentinelTodoDateTimeTriggers')).toMatchObject({ runtimeFlag: 'sentinelTodoDateTimeTriggersEnabled', ui: { label: 'Date/time overtures' } });
        for (const key of ['features.sentinelTodoJobs', 'features.sentinelTodoScrubber', 'features.sentinelTodoDateTimeTriggers']) {
            expect(`${byKey(key).ui?.label} ${byKey(key).ui?.hint}`).not.toMatch(/Scrubber|To-do jobs|prompt jobs|dated rules/);
        }
    });

    it('exposes Sentinel additional instructions as a live, experimental default-on toggle', () => {
        const def = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'features.sentinelAdditionalInstructions')!;
        expect(def.default).toBe(true);
        expect(def.ui?.hint).toContain('Enabled by default');
        expect(def.runtime).toBe('live');
        expect(def.runtimeFlag).toBe('sentinelAdditionalInstructionsEnabled');
        expect(def.ui).toMatchObject({
            tab: 'sentinel', group: 'sentinelMode', badge: 'experimental',
            testId: 'toggle-sentinel-additional-instructions-enabled',
        });
        expect(buildRuntimeFeatureFlags({}).sentinelAdditionalInstructionsEnabled).toBe(true);
        expect(DEFAULT_CONFIG.features.sentinelAdditionalInstructions).toBe(true);
        expect(buildRuntimeFeatures(mergeConfig(DEFAULT_CONFIG, {
            features: { sentinelAdditionalInstructions: false },
        })).sentinelAdditionalInstructionsEnabled).toBe(false);
        expect(buildRuntimeFeatureFlags({ features: { sentinelAdditionalInstructions: false } }).sentinelAdditionalInstructionsEnabled).toBe(false);
    });

    it('exposes Sentinel next steps as a live, experimental default-on toggle', () => {
        const def = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'features.sentinelNextSteps')!;
        expect(def.default).toBe(true);
        expect(def.ui?.hint).toContain('Enabled by default');
        expect(def.runtime).toBe('live');
        expect(def.runtimeFlag).toBe('sentinelNextStepsEnabled');
        expect(DEFAULT_CONFIG.features.sentinelNextSteps).toBe(true);
        expect(buildRuntimeFeatureFlags({}).sentinelNextStepsEnabled).toBe(true);
        expect(buildRuntimeFeatureFlags({ features: { sentinelNextSteps: false } }).sentinelNextStepsEnabled).toBe(false);
        expect(buildRuntimeFeatures(mergeConfig(DEFAULT_CONFIG, {
            features: { sentinelNextSteps: false },
        })).sentinelNextStepsEnabled).toBe(false);
    });

    it('exposes tool scripting as a live, default-on toggle', () => {
        const def = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'features.toolScripting')!;
        expect(def.default).toBe(true);
        expect(def.ui?.hint).toContain('Enabled by default');
        expect(def.runtime).toBe('live');
        expect(def.ui).toMatchObject({ group: 'review', testId: 'toggle-tool-scripting-enabled' });
        expect(DEFAULT_CONFIG.features.toolScripting).toBe(true);
        expect(buildRuntimeFeatures(DEFAULT_CONFIG).toolScriptingEnabled).toBe(true);
        expect(buildRuntimeFeatures(mergeConfig(DEFAULT_CONFIG, {
            features: { toolScripting: false },
        })).toolScriptingEnabled).toBe(false);
        expect(buildRuntimeFeatures(mergeConfig(DEFAULT_CONFIG, {
            features: { toolScripting: true },
        })).toolScriptingEnabled).toBe(true);
    });

    it('defaults MCP in tool scripts on and keeps the tool scripting dependency and opt-out', () => {
        const def = getAdminSettingDefinition('features.toolScriptingMcp')!;
        expect(def.default).toBe(true);
        expect(def.runtime).toBe('live');
        expect(def.ui).toMatchObject({
            group: 'review', badge: 'experimental',
            dependsOn: 'features.toolScripting',
            testId: 'toggle-tool-scripting-mcp-enabled',
        });
        expect(def.ui?.hint).toContain('Enabled by default');
        expect(DEFAULT_CONFIG.features.toolScriptingMcp).toBe(true);
        expect(readAdminSettingValue(def, {})).toBe(true);
        expect(readAdminSettingValue(def, { features: { toolScriptingMcp: false } })).toBe(false);
    });

    it('exposes the query pull request tool as a live, default-on toggle', () => {
        const def = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'features.queryPullRequestTool')!;
        expect(def.default).toBe(true);
        expect(def.runtime).toBe('live');
        expect(def.runtimeFlag).toBe('queryPullRequestToolEnabled');
        expect(def.ui).toMatchObject({ group: 'review', badge: 'experimental', testId: 'toggle-query-pull-request-tool-enabled' });
        expect(def.ui?.hint).toContain('Enabled by default');
        expect(DEFAULT_CONFIG.features.queryPullRequestTool).toBe(true);
        expect(buildRuntimeFeatures(DEFAULT_CONFIG).queryPullRequestToolEnabled).toBe(true);
        expect(buildRuntimeFeatureFlags({}).queryPullRequestToolEnabled).toBe(true);
        expect(buildRuntimeFeatures(mergeConfig(DEFAULT_CONFIG, {
            features: { queryPullRequestTool: false },
        })).queryPullRequestToolEnabled).toBe(false);
    });

    it('exposes Teams message reaction as an independent live, default-off toggle', () => {
        const reaction = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'features.teamsMessageReaction')!;
        expect(reaction.value).toEqual({ kind: 'boolean' });
        expect(reaction.default).toBe(false);
        expect(reaction.runtime).toBe('live');
        expect(reaction.runtimeFlag).toBe('teamsMessageReactionEnabled');
        expect(reaction.ui).toMatchObject({
            group: 'teamsBridge',
            testId: 'toggle-teams-message-reaction-enabled',
        });
        expect(readAdminSettingValue(reaction, {})).toBe(false);
        expect(buildRuntimeFeatures(DEFAULT_CONFIG).teamsMessageReactionEnabled).toBe(false);
        expect(buildRuntimeFeatures(mergeConfig(DEFAULT_CONFIG, {
            features: { teamsMessageReaction: true },
        })).teamsMessageReactionEnabled).toBe(true);
    });

    it('exposes Teams answer relay as an independent live, default-on toggle beside bridge observability', () => {
        const relay = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'features.teamsAiAnswerRelay')!;
        const bridge = getFeatureCardSettings('teamsBridge');
        expect(relay.default).toBe(true);
        expect(relay.runtime).toBe('live');
        expect(relay.absentFallback).toBeUndefined();
        expect(relay.runtimeFlag).toBe('teamsAiAnswerRelayEnabled');
        expect(relay.ui).toMatchObject({
            group: 'teamsBridge',
            label: 'Teams AI answer relay',
            testId: 'toggle-teams-ai-answer-relay-enabled',
        });
        expect(bridge.indexOf(relay)).toBe(bridge.indexOf(
            ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'features.teamsBridgeObservability')!,
        ) + 1);
        expect(readAdminSettingValue(relay, {})).toBe(true);
        expect(readAdminSettingValue(relay, { features: { teamsAiAnswerRelay: true } })).toBe(true);
        expect(readAdminSettingValue(relay, { features: { teamsAiAnswerRelay: false } })).toBe(false);
    });

    it('has unique testIds', () => {
        const seen = new Set<string>();
        for (const def of uiDefs) {
            expect(seen.has(def.ui!.testId), `duplicate testId: ${def.ui!.testId}`).toBe(false);
            seen.add(def.ui!.testId);
        }
    });

    it('uses known groups and unique order within each group', () => {
        const groupIds = new Set(FEATURE_CARD_GROUPS.map(g => g.id));
        for (const def of uiDefs) {
            expect(groupIds.has(def.ui!.group), `unknown group for ${def.key}`).toBe(true);
        }
        for (const group of FEATURE_CARD_GROUPS) {
            const orders = getFeatureCardSettings(group.id).map(d => d.ui!.order);
            expect(new Set(orders).size, `duplicate ui.order in group ${group.id}`).toBe(orders.length);
        }
    });

    it('has non-empty label and hint, and testIds follow the control convention', () => {
        for (const def of uiDefs) {
            expect(def.ui!.label.length, def.key).toBeGreaterThan(0);
            expect(def.ui!.hint.length, def.key).toBeGreaterThan(0);
            const prefix = def.ui!.control?.type === 'textarea' ? 'textarea-' : def.ui!.control ? 'select-' : 'toggle-';
            expect(def.ui!.testId.startsWith(prefix), `${def.key} testId should start with '${prefix}'`).toBe(true);
        }
    });

    it('dependsOn points at a boolean setting rendered on the card', () => {
        for (const def of uiDefs) {
            const dependsOn = def.ui!.dependsOn;
            if (!dependsOn) continue;
            const target = ADMIN_SETTING_DEFINITIONS.find(d => d.key === dependsOn);
            expect(target, `${def.key} dependsOn missing setting ${dependsOn}`).toBeDefined();
            expect(target!.value.kind, `${def.key} dependsOn non-boolean ${dependsOn}`).toBe('boolean');
            expect(target!.ui, `${def.key} dependsOn ${dependsOn} which is not on the card`).toBeDefined();
        }
    });

    it('select options are valid enum values', () => {
        for (const def of uiDefs) {
            if (def.ui!.control?.type !== 'select') continue;
            expect(def.value.kind).toBe('enum');
            const values = def.value.kind === 'enum' ? def.value.values : [];
            for (const option of def.ui!.control.options) {
                if (option.value === '' && def.value.kind === 'enum' && def.value.nullable) continue;
                expect(values, `${def.key} select option ${option.value}`).toContain(option.value);
            }
        }
    });

    // AC-03: `dreams.enabled` is rendered bespoke in the admin Dreams tab, not on
    // the general Features grid — it must stay a valid admin-editable definition
    // (live runtime flag) while omitting its `ui` block.
    it('keeps dreams.enabled admin-editable but off the Features card', () => {
        const dreams = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'dreams.enabled');
        expect(dreams, 'dreams.enabled must remain an admin setting').toBeDefined();
        expect(dreams!.ui, 'dreams.enabled must not be on the Features card').toBeUndefined();
        expect(dreams!.runtimeFlag).toBe('dreamsEnabled');
        expect(dreams!.runtime).toBe('live');
    });

    // AC-02: the Dreams tab renders this bespoke in minutes, but the admin
    // registry must keep the persisted millisecond field editable.
    it('keeps dreams.idleCheckIntervalMs admin-editable but off the Features card', () => {
        const interval = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'dreams.idleCheckIntervalMs');
        expect(interval, 'dreams.idleCheckIntervalMs must be an admin setting').toBeDefined();
        expect(interval!.ui, 'dreams.idleCheckIntervalMs must not be on the Features card').toBeUndefined();
        expect(interval!.default).toBe(300_000);
        expect(interval!.runtime).toBe('restartRequired');
    });

    // AC-01: the global system prompt is rendered bespoke on Admin -> System
    // Prompts (no Features-card `ui`), is live-editable, and clears on null/''.
    it('keeps chat.globalSystemPrompt admin-editable, live, nullable, and off the Features card', () => {
        const def = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'chat.globalSystemPrompt');
        expect(def, 'chat.globalSystemPrompt must be an admin setting').toBeDefined();
        expect(def!.ui, 'chat.globalSystemPrompt must not be on the Features card').toBeUndefined();
        expect(def!.runtime, 'chat.globalSystemPrompt must be live-editable').toBe('live');
        expect(def!.default).toBeUndefined();
        expect(def!.value).toMatchObject({ kind: 'string', nullable: true, clearOnEmpty: true });
        // Saving an empty prompt clears the stored value.
        const config: CLIConfig = {};
        applyAdminSettingValue(config, def!, 'be concise');
        expect(getConfigValueAtPath(config, 'chat.globalSystemPrompt')).toBe('be concise');
        applyAdminSettingValue(config, def!, '');
        expect(getConfigValueAtPath(config, 'chat.globalSystemPrompt')).toBeUndefined();
    });

    // AC-01 (plans-dep-tab-admin-toggle): a global boolean `showPlanDepTab`
    // defaulting to false, on the Features card under devTools, with a runtime
    // flag so the SPA can gate the deprecated Plans/Tasks sub-tab.
    it('exposes showPlanDepTab as a Features toggle defaulting to off', () => {
        const def = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'showPlanDepTab');
        expect(def, 'showPlanDepTab must be an admin setting').toBeDefined();
        expect(def!.value).toEqual({ kind: 'boolean' });
        expect(def!.default, 'showPlanDepTab must default to off (opt-in)').toBe(false);
        expect(def!.runtime).toBe('live');
        expect(def!.runtimeFlag).toBe('showPlanDepTab');
        expect(def!.ui, 'showPlanDepTab must appear on the Features card').toBeDefined();
        expect(def!.ui!.group).toBe('devTools');
        expect(def!.ui!.label).toBe('Show Plans (Dep.) tab');
        expect(def!.ui!.hint, 'hint should note the tab is deprecated').toMatch(/deprecated/i);
        // Rendered on the Features card in the devTools group.
        expect(getFeatureCardSettings('devTools').some(d => d.key === 'showPlanDepTab')).toBe(true);
        // Runtime flag reads false when absent from a partial config.
        expect(buildRuntimeFeatureFlags({}).showPlanDepTab).toBe(false);
    });

    // The chat Style selector ships on: it defaults to true so a fresh install
    // gets the chip, but keeps the `experimental` badge and stays
    // bootstrap-conservative (absentFallback false) so a legacy partial config
    // that predates the flag still reads off.
    it('exposes the chat style selector as a default-on experimental feature', () => {
        const def = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'features.chatStyleSelector');
        expect(def, 'features.chatStyleSelector must be an admin setting').toBeDefined();
        expect(def!.value).toEqual({ kind: 'boolean' });
        expect(def!.default, 'chat style selector must default on').toBe(true);
        expect(def!.absentFallback, 'chat style selector must stay bootstrap-conservative').toBe(false);
        expect(def!.runtime).toBe('live');
        expect(def!.runtimeFlag).toBe('chatStyleSelectorEnabled');
        expect(def!.ui?.group).toBe('aiModes');
        expect(def!.ui?.label).toBe('Chat style selector');
        expect(def!.ui?.badge, 'chat style selector stays experimental').toBe('experimental');
        expect(def!.ui?.hint).toMatch(/enabled by default/i);
        expect(getFeatureCardSettings('aiModes').some(d => d.key === 'features.chatStyleSelector')).toBe(true);
        // Resolved config (all fields present) reads the on default; a legacy
        // partial config that lacks the key still reads off.
        expect(DEFAULT_CONFIG.features.chatStyleSelector).toBe(true);
        expect(buildRuntimeFeatures(DEFAULT_CONFIG).chatStyleSelectorEnabled).toBe(true);
        expect(buildRuntimeFeatureFlags({}).chatStyleSelectorEnabled).toBe(false);
        // An explicit opt-out in the config file still wins over the on default.
        expect(buildRuntimeFeatureFlags({ features: { chatStyleSelector: false } }).chatStyleSelectorEnabled).toBe(false);
    });

    it('exposes follow-up provider switching as a live default-off capability', () => {
        const def = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'features.chatProviderSwitching');
        expect(def).toBeDefined();
        expect(def!.value).toEqual({ kind: 'boolean' });
        expect(def!.default).toBe(false);
        expect(def!.runtime).toBe('live');
        expect(def!.runtimeFlag).toBe('chatProviderSwitchingEnabled');
        expect(def!.ui?.group).toBe('aiModes');
        expect(def!.ui?.badge).toBe('experimental');
        expect(DEFAULT_CONFIG.features.chatProviderSwitching).toBe(false);
        expect(buildRuntimeFeatures(DEFAULT_CONFIG).chatProviderSwitchingEnabled).toBe(false);
        expect(buildRuntimeFeatureFlags({ features: { chatProviderSwitching: true } }).chatProviderSwitchingEnabled).toBe(true);
    });

    // AC-03 (chat-folders): a default-off Features toggle on the dashboard card
    // with a live runtime flag, so the SPA can gate all folder UI while the
    // REST routes and the schema migration ship regardless of the flag.
    it('exposes chat folders as a default-off experimental feature', () => {
        const def = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'features.chatFolders');
        expect(def, 'features.chatFolders must be an admin setting').toBeDefined();
        expect(def!.value).toEqual({ kind: 'boolean' });
        expect(def!.default, 'chat folders must default off (opt-in)').toBe(false);
        expect(def!.runtime).toBe('live');
        expect(def!.runtimeFlag).toBe('chatFoldersEnabled');
        expect(def!.ui, 'chat folders must appear on the Features card').toBeDefined();
        expect(def!.ui).toMatchObject({ tab: 'appearance', group: 'uiChat' });
        expect(def!.ui!.label).toBe('Chat folders');
        expect(def!.ui!.badge).toBe('experimental');
        expect(def!.ui!.hint).toMatch(/disabled by default/i);
        expect(getFeatureCardSettings('uiChat', 'appearance').some(d => d.key === 'features.chatFolders')).toBe(true);
        // Off in the resolved default config, off when absent from a partial
        // config, and on only when the config file opts in.
        expect(DEFAULT_CONFIG.features.chatFolders).toBe(false);
        expect(buildRuntimeFeatures(DEFAULT_CONFIG).chatFoldersEnabled).toBe(false);
        expect(buildRuntimeFeatureFlags({}).chatFoldersEnabled).toBe(false);
        expect(buildRuntimeFeatureFlags({ features: { chatFolders: true } }).chatFoldersEnabled).toBe(true);
    });

    it('exposes Sentinel result cards as default-on, live and presentation-only with explicit opt-out', () => {
        const def = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'features.sentinelResultCards')!;
        expect(def.default).toBe(true);
        expect(def.runtime).toBe('live');
        expect(def.ui).toMatchObject({ tab: 'appearance', group: 'uiChat' });
        expect(def.ui?.hint).toMatch(/enabled by default/i);
        expect(def.ui?.hint).toMatch(/presentation only/i);
        expect(DEFAULT_CONFIG.features.sentinelResultCards).toBe(true);
        expect(readAdminSettingValue(def, {})).toBe(true);
        expect(readAdminSettingValue(def, { features: { sentinelResultCards: false } })).toBe(false);
        expect(buildRuntimeFeatures(DEFAULT_CONFIG).sentinelResultCardsEnabled).toBe(true);
        expect(buildRuntimeFeatureFlags({}).sentinelResultCardsEnabled).toBe(true);
        expect(buildRuntimeFeatureFlags({ features: {} }).sentinelResultCardsEnabled).toBe(true);
        expect(buildRuntimeFeatureFlags({ features: { sentinelResultCards: true } }).sentinelResultCardsEnabled).toBe(true);
        expect(buildRuntimeFeatureFlags({ features: { sentinelResultCards: false } }).sentinelResultCardsEnabled).toBe(false);
    });

    it('exposes sidebar refresh as a default-on Appearance setting', () => {
        const def = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'features.railManualRefresh')!;
        expect(def.default).toBe(true);
        expect(def.runtime).toBe('live');
        expect(def.ui?.tab).toBe('appearance');
        expect(def.ui?.testId).toBe('toggle-rail-manual-refresh-enabled');
        expect(def.ui?.hint).toMatch(/enabled by default/i);
        expect(DEFAULT_CONFIG.features.railManualRefresh).toBe(true);
        expect(buildRuntimeFeatureFlags({}).railManualRefreshEnabled).toBe(true);
        expect(buildRuntimeFeatureFlags({ features: { railManualRefresh: true } }).railManualRefreshEnabled).toBe(true);
    });

    it.each([false, true])('ignores saved rail Git flag %s across config and runtime surfaces', saved => {
        const input = { features: { railGitSummary: saved } };
        const parsed = CLIConfigSchema.parse(input);
        const resolved = mergeConfig(DEFAULT_CONFIG, parsed as CLIConfig);
        expect(resolved.features).not.toHaveProperty('railGitSummary');
        expect(DEFAULT_CONFIG.features).not.toHaveProperty('railGitSummary');
        expect(CONFIG_SOURCE_KEYS).not.toContain('features.railGitSummary');
        expect(ADMIN_EDITABLE_KEYS).not.toContain('features.railGitSummary');
        expect(getAdminSettingDefinition('features.railGitSummary')).toBeUndefined();
        expect(buildRuntimeFeatureFlags(input)).not.toHaveProperty('railGitSummaryEnabled');
        expect(buildRuntimeFeatures(resolved)).not.toHaveProperty('railGitSummaryEnabled');
    });

    it('enables the experimental Desktop Admin machine selector by default with an explicit false opt-out', () => {
        const def = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'features.adminMachineSwitch');
        expect(def, 'features.adminMachineSwitch must be an admin setting').toBeDefined();
        expect(def!.value).toEqual({ kind: 'boolean' });
        expect(def!.default).toBe(true);
        expect(def!.absentFallback).toBeUndefined();
        expect(def!.runtime).toBe('live');
        expect(def!.runtimeFlag).toBe('adminMachineSwitchEnabled');
        expect(def!.ui!.badge).toBe('experimental');
        expect(def!.ui!.hint).toMatch(/enabled by default/i);
        expect(def!.ui!.hint).not.toMatch(/disabled by default/i);
        expect(DEFAULT_CONFIG.features.adminMachineSwitch).toBe(true);
        expect(buildRuntimeFeatures(DEFAULT_CONFIG).adminMachineSwitchEnabled).toBe(true);
        expect(buildRuntimeFeatureFlags({}).adminMachineSwitchEnabled).toBe(true);
        expect(buildRuntimeFeatureFlags({ features: {} }).adminMachineSwitchEnabled).toBe(true);
        expect(buildRuntimeFeatureFlags({ features: { adminMachineSwitch: true } }).adminMachineSwitchEnabled).toBe(true);
        expect(buildRuntimeFeatureFlags({ features: { adminMachineSwitch: false } }).adminMachineSwitchEnabled).toBe(false);
    });

    it('exposes the collapsed-rail Admin and quota shortcuts as a default-on Appearance setting', () => {
        const def = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'features.railStatusActions');
        expect(def, 'features.railStatusActions must be an admin setting').toBeDefined();
        expect(def!.value).toEqual({ kind: 'boolean' });
        expect(def!.default).toBe(true);
        expect(def!.runtime).toBe('live');
        expect(def!.runtimeFlag).toBe('railStatusActionsEnabled');
        expect(def!.ui!.tab).toBe('appearance');
        expect(def!.ui!.badge).toBe('experimental');
        expect(def!.ui!.hint).toMatch(/enabled by default/i);
        expect(def!.ui!.testId).toBe('toggle-rail-status-actions-enabled');
        expect(DEFAULT_CONFIG.features.railStatusActions).toBe(true);
        expect(buildRuntimeFeatureFlags({}).railStatusActionsEnabled).toBe(true);
        expect(buildRuntimeFeatureFlags({ features: { railStatusActions: true } }).railStatusActionsEnabled).toBe(true);
    });

    // Explorer multi-tab editor: a default-off Features toggle with a live
    // runtime flag, so the SPA can gate the whole tab strip while the existing
    // single-preview Explorer stays the shipped behavior.
    it('keeps explorer editor tabs on the Features card', () => {
        const def = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'features.explorerEditorTabs');
        expect(def, 'features.explorerEditorTabs must be an admin setting').toBeDefined();
        expect(def!.value).toEqual({ kind: 'boolean' });
        expect(def!.ui!.label).toBe('Explorer editor tabs');
        expect(getFeatureCardSettings('editorFiles').some(d => d.key === 'features.explorerEditorTabs')).toBe(true);
    });

    it.each([
        ['features.explorerEditorTabs', 'explorerEditorTabs', 'explorerEditorTabsEnabled', 'editorFiles', 10],
        ['features.markdownPanelPreview', 'markdownPanelPreview', 'markdownPanelPreviewEnabled', 'editorFiles', 20],
        ['features.panelSourceSplit', 'panelSourceSplit', 'panelSourceSplitEnabled', 'editorFiles', 30],
        ['features.explorerDelete', 'explorerDelete', 'explorerDeleteEnabled', 'editorFiles', 60],
        ['features.panelTabReordering', 'panelTabReordering', 'panelTabReorderingEnabled', 'editorFiles', 40],
        ['features.schedulerDelayHint', 'schedulerDelayHint', 'schedulerDelayHintEnabled', 'uiGeneral', 75],
    ] as const)('enables experimental %s by default with an explicit false opt-out', (key, field, flag, group, order) => {
        const def = ADMIN_SETTING_DEFINITIONS.find(d => d.key === key)!;
        expect(def.default).toBe(true);
        expect(def.absentFallback).toBeUndefined();
        expect(def.runtime).toBe('live');
        expect(def.runtimeFlag).toBe(flag);
        expect(def.ui).toMatchObject({ tab: 'appearance', group, order, badge: 'experimental' });
        expect(def.ui!.hint).toMatch(/enabled by default/i);
        expect(def.ui!.hint).not.toMatch(/disabled by default/i);
        expect(DEFAULT_CONFIG.features[field]).toBe(true);
        expect(buildRuntimeFeatures(DEFAULT_CONFIG)[flag]).toBe(true);
        expect(buildRuntimeFeatureFlags({})[flag]).toBe(true);
        expect(buildRuntimeFeatureFlags({ features: {} })[flag]).toBe(true);
        expect(buildRuntimeFeatureFlags({ features: { [field]: true } })[flag]).toBe(true);
        expect(buildRuntimeFeatureFlags({ features: { [field]: false } })[flag]).toBe(false);
    });

    it('keeps the explicit permanent Explorer deletion switch', () => {
        expect(buildRuntimeFeatureFlags({ features: { explorerDelete: true } }).explorerDeleteEnabled).toBe(true);
        expect(buildRuntimeFeatureFlags({ features: { explorerDelete: false } }).explorerDeleteEnabled).toBe(false);
    });

    it('exposes panel tab groups as a live, experimental default-on Appearance toggle', () => {
        const def = getAdminSettingDefinition('features.panelTabGroups')!;
        expect(def.value).toEqual({ kind: 'boolean' });
        expect(def.default).toBe(true);
        expect(def.runtime).toBe('live');
        expect(def.runtimeFlag).toBe('panelTabGroupsEnabled');
        expect(def.ui).toMatchObject({
            tab: 'appearance', group: 'editorFiles', order: 45, badge: 'experimental',
            testId: 'toggle-panel-tab-groups-enabled',
        });
        expect(def.ui?.hint).toContain('Enabled by default.');
        expect(DEFAULT_CONFIG.features.panelTabGroups).toBe(true);
        expect(buildRuntimeFeatureFlags({}).panelTabGroupsEnabled).toBe(true);
        expect(buildRuntimeFeatureFlags({ features: {} }).panelTabGroupsEnabled).toBe(true);
        expect(buildRuntimeFeatures(DEFAULT_CONFIG).panelTabGroupsEnabled).toBe(true);
        // A saved opt-out survives the default flip.
        expect(buildRuntimeFeatureFlags({ features: { panelTabGroups: false } }).panelTabGroupsEnabled).toBe(false);
        expect(buildRuntimeFeatures(mergeConfig(DEFAULT_CONFIG, {
            features: { panelTabGroups: false },
        })).panelTabGroupsEnabled).toBe(false);
    });

    it('omits panel tab categories from settings, defaults, schema leaves, sources and runtime flags', () => {
        const key = 'features.panelTabCategories';
        expect(getAdminSettingDefinition(key)).toBeUndefined();
        expect(ADMIN_SETTING_KEYS).not.toContain(key);
        expect(ADMIN_EDITABLE_KEYS).not.toContain(key);
        expect(CONFIG_SOURCE_KEYS).not.toContain(key);
        expect(getFeatureCardSettings('editorFiles', 'appearance').some(def => def.ui?.label === 'Panel tab categories')).toBe(false);
        expect(DEFAULT_CONFIG.features).not.toHaveProperty('panelTabCategories');
        expect(buildRuntimeFeatureFlags({})).not.toHaveProperty('panelTabCategoriesEnabled');
        expect(buildRuntimeFeatures(DEFAULT_CONFIG)).not.toHaveProperty('panelTabCategoriesEnabled');

        // Unknown file keys remain readable, but are not schema leaves or resolved settings.
        const stale = { features: { panelTabCategories: 'unused', panelTabGroups: true } };
        expect(CLIConfigSchema.safeParse(stale).success).toBe(true);
        const resolved = mergeConfig(DEFAULT_CONFIG, stale);
        expect(resolved.features).not.toHaveProperty('panelTabCategories');
        expect(resolved.features.panelTabGroups).toBe(true);
        expect(buildRuntimeFeatures(resolved)).not.toHaveProperty('panelTabCategoriesEnabled');
    });

    it('exposes binary-file Open in Explorer as a live, experimental default-on Appearance toggle', () => {
        const def = getAdminSettingDefinition('features.binaryFileReveal')!;
        expect(def.value).toEqual({ kind: 'boolean' });
        expect(def.default).toBe(true);
        expect(def.absentFallback).toBeUndefined();
        expect(def.ui?.hint).toContain('Enabled by default');
        expect(def.runtime).toBe('live');
        expect(def.runtimeFlag).toBe('binaryFileRevealEnabled');
        expect(def.ui).toMatchObject({
            tab: 'appearance', group: 'editorFiles', badge: 'experimental',
            testId: 'toggle-binary-file-reveal-enabled',
        });
        expect(DEFAULT_CONFIG.features.binaryFileReveal).toBe(true);
        expect(buildRuntimeFeatureFlags({}).binaryFileRevealEnabled).toBe(true);
        expect(buildRuntimeFeatures(DEFAULT_CONFIG).binaryFileRevealEnabled).toBe(true);
        expect(buildRuntimeFeatures(mergeConfig(DEFAULT_CONFIG, {
            features: { binaryFileReveal: false },
        })).binaryFileRevealEnabled).toBe(false);
    });

    it('exposes file history as a live, experimental default-off Appearance toggle', () => {
        const def = getAdminSettingDefinition('features.fileHistory')!;
        expect(def.value).toEqual({ kind: 'boolean' });
        expect(def.default).toBe(false);
        expect(def.ui?.hint).toContain('Disabled by default');
        expect(def.runtime).toBe('live');
        expect(def.runtimeFlag).toBe('fileHistoryEnabled');
        expect(def.ui).toMatchObject({
            tab: 'appearance', group: 'editorFiles', badge: 'experimental',
            testId: 'toggle-file-history-enabled',
        });
        expect(DEFAULT_CONFIG.features.fileHistory).toBe(false);
        expect(buildRuntimeFeatureFlags({}).fileHistoryEnabled).toBe(false);
        expect(buildRuntimeFeatures(DEFAULT_CONFIG).fileHistoryEnabled).toBe(false);
        expect(buildRuntimeFeatures(mergeConfig(DEFAULT_CONFIG, {
            features: { fileHistory: true },
        })).fileHistoryEnabled).toBe(true);
    });

    it('exposes file blame as a live, experimental default-off Appearance toggle', () => {
        const def = getAdminSettingDefinition('features.fileBlame')!;
        expect(def.value).toEqual({ kind: 'boolean' });
        expect(def.default).toBe(false);
        expect(def.ui?.hint).toContain('Disabled by default');
        expect(def.runtime).toBe('live');
        expect(def.runtimeFlag).toBe('fileBlameEnabled');
        expect(def.ui).toMatchObject({
            tab: 'appearance', group: 'editorFiles', badge: 'experimental',
            testId: 'toggle-file-blame-enabled',
        });
        expect(DEFAULT_CONFIG.features.fileBlame).toBe(false);
        expect(buildRuntimeFeatureFlags({}).fileBlameEnabled).toBe(false);
        expect(buildRuntimeFeatures(DEFAULT_CONFIG).fileBlameEnabled).toBe(false);
        expect(buildRuntimeFeatures(mergeConfig(DEFAULT_CONFIG, {
            features: { fileBlame: true },
        })).fileBlameEnabled).toBe(true);
    });

    it('has no panel address bar setting or runtime flag; coc:// pages are always on', () => {
        expect(getAdminSettingDefinition('features.panelAddressBar')).toBeUndefined();
        expect(DEFAULT_CONFIG.features).not.toHaveProperty('panelAddressBar');
        expect(buildRuntimeFeatureFlags({})).not.toHaveProperty('panelAddressBarEnabled');
    });

    it.each(['features.chatHistoryPaging'])('defaults experimental %s on and keeps explicit false', key => {
        const def = getAdminSettingDefinition(key)!;
        const name = key.slice('features.'.length);
        expect(def.default).toBe(true);
        expect(def.absentFallback).toBeUndefined();
        expect(def.runtime).toBe('live');
        expect(def.ui).toMatchObject({ badge: 'experimental' });
        expect(def.ui?.hint).toContain('Enabled by default');
        expect((DEFAULT_CONFIG.features as Record<string, unknown>)[name]).toBe(true);
        expect(readAdminSettingValue(def, {})).toBe(true);
        expect(readAdminSettingValue(def, { features: { [name]: false } })).toBe(false);
    });

    it('exposes Sentinel To-do inline Notes editing as a live, experimental default-on Sentinel toggle', () => {
        const def = getAdminSettingDefinition('features.sentinelTodoInlineNotes')!;
        expect(def.value).toEqual({ kind: 'boolean' });
        expect(def.default).toBe(true);
        expect(def.runtime).toBe('live');
        expect(def.runtimeFlag).toBe('sentinelTodoInlineNotesEnabled');
        expect(def.ui).toMatchObject({
            tab: 'sentinel', group: 'sentinelTodos', badge: 'experimental',
            testId: 'toggle-sentinel-todo-inline-notes-enabled',
        });
        expect(DEFAULT_CONFIG.features.sentinelTodoInlineNotes).toBe(true);
        expect(buildRuntimeFeatureFlags({}).sentinelTodoInlineNotesEnabled).toBe(true);
        expect(buildRuntimeFeatures(DEFAULT_CONFIG).sentinelTodoInlineNotesEnabled).toBe(true);
        expect(buildRuntimeFeatures(mergeConfig(DEFAULT_CONFIG, {
            features: { sentinelTodoInlineNotes: true },
        })).sentinelTodoInlineNotesEnabled).toBe(true);
    });

    it('exposes browser tab shortcuts as a live, experimental default-on Browser page toggle', () => {
        const def = getAdminSettingDefinition('features.browserTabShortcuts')!;
        expect(def.value).toEqual({ kind: 'boolean' });
        expect(def.default).toBe(true);
        expect(def.runtime).toBe('live');
        expect(def.runtimeFlag).toBe('browserTabShortcutsEnabled');
        expect(def.ui).toMatchObject({
            tab: 'browser', group: 'browserPages', badge: 'experimental',
            testId: 'toggle-browser-tab-shortcuts-enabled',
        });
        expect(def.ui?.hint).not.toMatch(/disabled by default/i);
        expect(DEFAULT_CONFIG.features.browserTabShortcuts).toBe(true);
        expect(buildRuntimeFeatureFlags({}).browserTabShortcutsEnabled).toBe(true);
        expect(buildRuntimeFeatures(DEFAULT_CONFIG).browserTabShortcutsEnabled).toBe(true);
        expect(buildRuntimeFeatures(mergeConfig(DEFAULT_CONFIG, {
            features: { browserTabShortcuts: false },
        })).browserTabShortcutsEnabled).toBe(false);
    });

    it('exposes conversation browser tabs as a live, experimental default-off Browser page toggle', () => {
        const def = getAdminSettingDefinition('features.chatScopedBrowserTabs')!;
        expect(def.value).toEqual({ kind: 'boolean' });
        expect(def.default).toBe(false);
        expect(def.runtime).toBe('live');
        expect(def.runtimeFlag).toBe('chatScopedBrowserTabsEnabled');
        expect(def.ui).toMatchObject({
            tab: 'browser', group: 'browserPages', badge: 'experimental',
            testId: 'toggle-chat-scoped-browser-tabs-enabled',
        });
        expect(def.ui?.hint).toMatch(/disabled by default/i);
        expect(DEFAULT_CONFIG.features.chatScopedBrowserTabs).toBe(false);
        expect(buildRuntimeFeatureFlags({}).chatScopedBrowserTabsEnabled).toBe(false);
        expect(buildRuntimeFeatures(DEFAULT_CONFIG).chatScopedBrowserTabsEnabled).toBe(false);
        expect(buildRuntimeFeatures(mergeConfig(DEFAULT_CONFIG, {
            features: { chatScopedBrowserTabs: true },
        })).chatScopedBrowserTabsEnabled).toBe(true);
    });

    it('exposes browser favorites as a live, experimental default-off Browser page toggle', () => {
        const def = getAdminSettingDefinition('features.browserFavorites')!;
        expect(def.value).toEqual({ kind: 'boolean' });
        expect(def.default).toBe(false);
        expect(def.runtime).toBe('live');
        expect(def.runtimeFlag).toBe('browserFavoritesEnabled');
        expect(def.ui).toMatchObject({
            tab: 'browser', group: 'browserPages', badge: 'experimental',
            testId: 'toggle-browser-favorites-enabled',
        });
        expect(def.ui?.hint).toMatch(/disabled by default/i);
        expect(DEFAULT_CONFIG.features.browserFavorites).toBe(false);
        expect(buildRuntimeFeatureFlags({}).browserFavoritesEnabled).toBe(false);
        expect(buildRuntimeFeatures(DEFAULT_CONFIG).browserFavoritesEnabled).toBe(false);
        expect(buildRuntimeFeatures(mergeConfig(DEFAULT_CONFIG, {
            features: { browserFavorites: true },
        })).browserFavoritesEnabled).toBe(true);
    });

    // Repo-group aggregated chats: a default-off live toggle that gates the
    // group's combined chat list; the read-only feed route ships regardless.
    it('exposes repo-group aggregated chats as a default-off experimental feature', () => {
        const def = ADMIN_SETTING_DEFINITIONS.find(d => d.key === 'features.repoGroupAggregatedChats');
        expect(def, 'features.repoGroupAggregatedChats must be an admin setting').toBeDefined();
        expect(def!.value).toEqual({ kind: 'boolean' });
        expect(def!.default).toBe(false);
        expect(def!.runtime).toBe('live');
        expect(def!.runtimeFlag).toBe('repoGroupAggregatedChatsEnabled');
        expect(def!.ui).toMatchObject({ tab: 'appearance', group: 'uiChat' });
        expect(def!.ui!.badge).toBe('experimental');
        expect(def!.ui!.hint).toMatch(/disabled by default/i);
        expect(getFeatureCardSettings('uiChat', 'appearance').some(d => d.key === 'features.repoGroupAggregatedChats')).toBe(true);
        expect(DEFAULT_CONFIG.features.repoGroupAggregatedChats).toBe(false);
        expect(buildRuntimeFeatures(DEFAULT_CONFIG).repoGroupAggregatedChatsEnabled).toBe(false);
        expect(buildRuntimeFeatureFlags({}).repoGroupAggregatedChatsEnabled).toBe(false);
        expect(buildRuntimeFeatureFlags({ features: { repoGroupAggregatedChats: true } }).repoGroupAggregatedChatsEnabled).toBe(true);
    });

    it('omits the retired triggers setting from schema, Admin and runtime even in old configs', () => {
        expect(ADMIN_SETTING_DEFINITIONS.some(d => d.key === 'triggers.enabled' || d.ui?.label === 'Triggers (CI auto-fix)')).toBe(false);
        expect(ADMIN_EDITABLE_KEYS).not.toContain('triggers.enabled');
        expect(CONFIG_SOURCE_KEYS).not.toContain('triggers.enabled');
        expect(DEFAULT_CONFIG).not.toHaveProperty('triggers');
        for (const enabled of [false, true]) {
            const parsed = CLIConfigSchema.parse({ triggers: { enabled } } as unknown as CLIConfig);
            const config = mergeConfig(DEFAULT_CONFIG, parsed);
            expect(config).not.toHaveProperty('triggers');
            expect(buildRuntimeFeatures(config)).not.toHaveProperty('triggersEnabled');
            expect(buildRuntimeFeatureFlags(parsed)).not.toHaveProperty('triggersEnabled');
        }
    });
});

describe('feature toggle settings-tab placement', () => {
    const EXPECTED_TABS: Record<string, FeatureSettingTab> = {
        // AI & Execution
        'ralph.enabled': 'ai',
        'features.ralphMultiAgentGrill': 'ai',
        'forEach.enabled': 'ai',
        'mapReduce.enabled': 'ai',
        'dangerousCommandGuard.enabled': 'ai',
        'effortLevels.enabled': 'ai',
        'copilot.transformTransport': 'ai',
        'features.gitWorktreeExecution': 'ai',
        // Chat (functional chat behavior only; chat UI lives on Appearance)
        'features.chatProviderSwitching': 'chat',
        'features.chatHistoryPaging': 'chat',
        'features.quickAskSidenotes': 'chat',
        'features.sessionContextAttachments': 'chat',
        'features.chatPad': 'chat',
        'features.chatStyleSelector': 'chat',
        // Sentinel
        'sentinel.enabled': 'sentinel',
        'features.sentinelNextSteps': 'sentinel',
        'features.sentinelTargetAutocomplete': 'sentinel',
        'features.sentinelTodoDependencies': 'sentinel',
        'features.sentinelTodoCategories': 'sentinel',
        'features.sentinelTodoExternalReferences': 'sentinel',
        'features.sentinelTodoInlineNotes': 'sentinel',
        'features.sentinelTodoScrubber': 'sentinel',
        'features.sentinelTodoJobs': 'sentinel',
        'features.sentinelAdditionalInstructions': 'sentinel',
        'features.sentinelPrOutcomeWake': 'sentinel',
        'features.sentinelFollowUpResults': 'sentinel',
        'features.sentinelRemoteResults': 'sentinel',
        'features.sentinelTodoDateTimeTriggers': 'sentinel',
        'features.sentinelDesktopMirror': 'sentinel',
        // Appearance — every UI-only preference and feature toggle
        'features.composerWordHint': 'appearance',
        'voice.enabled': 'appearance',
        'voice.engine': 'appearance',
        'voice.model': 'appearance',
        'features.chatFolders': 'appearance',
        'features.repoGroupAggregatedChats': 'appearance',
        'features.sentinelResultCards': 'appearance',
        'features.commitChatLens': 'appearance',
        'features.commitChatLensDormantMode': 'appearance',
        'features.schedulesInScheduledSlide': 'appearance',
        'features.explorerEditorTabs': 'appearance',
        'features.markdownPanelPreview': 'appearance',
        'features.panelSourceSplit': 'appearance',
        'features.diffFilePicker': 'appearance',
        'features.diffContentSearch': 'appearance',
        'features.diffEngineToggle': 'appearance',
        'vimNavigation.enabled': 'appearance',
        'features.scopeSwitcher': 'appearance',
        'features.pinnedScopes': 'appearance',
        'features.railManualRefresh': 'appearance',
        'features.railStatusActions': 'appearance',
        'features.schedulerDelayHint': 'appearance',
        'features.explorerDelete': 'appearance',
        'features.panelTabReordering': 'appearance',
        'features.panelTabGroups': 'appearance',
        'features.binaryFileReveal': 'appearance',
        'features.fileHistory': 'appearance',
        'features.fileBlame': 'appearance',
        'features.htmlPageTab': 'browser',
        'features.browserTabShortcuts': 'browser',
        'features.chatScopedBrowserTabs': 'browser',
        'features.browserFavorites': 'browser',
        'features.browserSearchEngine': 'browser',
        'scratchpad.layout': 'appearance',
        // Editors (functional editor behavior only)
        'features.arxivPaperIngest': 'editors',
        // Connectors → Teams
        'features.teamsBridgeObservability': 'teams',
        'features.teamsAiAnswerRelay': 'teams',
        'features.teamsMessageReaction': 'teams',
        'features.teamsOutboundCompliance': 'teams',
        'teamsOutboundCompliance.prompt': 'teams',
        'teamsRouting.workspaceId': 'teams',
        'features.teamsIc3OwnCommands': 'teams',
        'teamsIc3OwnCommands.workspaceId': 'teams',
        'features.teamsReactionDelegation': 'teams',
        'teamsReactionDelegation.workspaceId': 'teams',
        'teamsReactionDelegation.dispatcherSkill': 'teams',
        // Integrations (bot-managed conversations also covers WhatsApp)
        'features.botManagedConversations': 'integrations',
        'mcpOauth.enabled': 'integrations',
        'features.mcpServer': 'integrations',
        'mcpOauth.autoRefresh.enabled': 'integrations',
        'kusto.enabled': 'integrations',
        'workItems.sync.enabled': 'integrations',
        // Features (module/tool-level toggles stay)
        'myWork.enabled': 'features',
        'myWork.todayView': 'features',
        'myLife.enabled': 'features',
        'scratchpad.enabled': 'features',
        'terminal.enabled': 'features',
        'workflows.enabled': 'features',
        'pullRequests.enabled': 'features',
        'pullRequests.suggestions': 'features',
        'pullRequests.autoClassifyTeam': 'features',
        'servers.enabled': 'features',
        'showPlanDepTab': 'features',
        'workItems.hierarchy.enabled': 'features',
        'workItems.aiAuthoring.enabled': 'features',
        'workItems.workflow.enabled': 'features',
        'cron.enabled': 'features',
        'canvas.enabled': 'features',
        'canvasExtensions.enabled': 'features',
        'canvasExtensions.singletonPerSession': 'features',
        'browserControl.backgroundEnabled': 'browser',
        'browserControl.navigationApprovalEnabled': 'browser',
        'browserControl.enabled': 'browser',
        'browserControl.framesEnabled': 'browser',
        'browserControl.richPasteEnabled': 'browser',
        'browserControl.humanTakeoverEnabled': 'browser',
        'browserControl.cursorOverlayEnabled': 'browser',
        'browserControl.demoRecordingEnabled': 'browser',
        'browserControl.annotationEnabled': 'browser',
        'excalidraw.enabled': 'features',
        'LLMToolSystemOne.enabled': 'features',
        'features.toolScripting': 'features',
        'features.toolScriptingMcp': 'features',
        'features.queryPullRequestTool': 'features',
        'features.sensitiveInput': 'browser',
        'features.focusedDiff': 'features',
        'features.gitCrossCloneCherryPick': 'features',
        'features.nativeCliSessions': 'features',
        'features.adminMachineSwitch': 'features',
        'features.repoGroupExclusiveWriter': 'features',
    };

    const uiDefs = ADMIN_SETTING_DEFINITIONS.filter(d => d.ui);

    it('keeps exactly the existing Sentinel inventory, defaults and runtime contracts', () => {
        const sentinelDefs = ADMIN_SETTING_DEFINITIONS.filter(d => /sentinel/i.test(d.key));
        const sentinelKeys = Object.keys(EXPECTED_TABS).filter(key => EXPECTED_TABS[key] === 'sentinel').sort();
        // Result cards are presentation-only, so they live on Appearance.
        expect(sentinelDefs.map(d => d.key).sort()).toEqual([...sentinelKeys, 'features.sentinelResultCards'].sort());
        expect(uiDefs.filter(d => getFeatureSettingTab(d) === 'sentinel').map(d => d.key).sort()).toEqual(sentinelKeys);
        const runtime = buildRuntimeFeatureFlags({});
        for (const def of sentinelDefs) {
            const expectedDefault = !['sentinel.enabled', 'features.sentinelDesktopMirror'].includes(def.key);
            expect(def.default, def.key).toBe(expectedDefault);
            expect(readAdminSettingValue(def, {}), def.key).toBe(expectedDefault);
            expect(def.runtime, def.key).toBe('live');
            expect(def.runtimeFlag).toBe(def.key === 'sentinel.enabled'
                ? 'sentinelEnabled' : `${def.key.slice('features.'.length)}Enabled`);
            expect(runtime[def.runtimeFlag!], def.key).toBe(expectedDefault);
            expect(def.ui?.dependsOn, def.key).toBe(def.key === 'features.sentinelTodoJobs' ? 'sentinel.enabled' : undefined);
            expect(def.ui?.badge, def.key).toBe('experimental');
        }
    });

    // The Editors tab keeps only functional editor behavior; editor UI
    // toggles moved to Appearance without changing keys, defaults, live
    // runtime or opt-in badges.
    it('keeps only functional editor settings on the Editors tab', () => {
        const editorDefs = uiDefs.filter(d => getFeatureSettingTab(d) === 'editors');
        expect(editorDefs.map(d => [d.key, d.ui!.group])).toEqual([['features.arxivPaperIngest', 'editorNotes']]);
        for (const key of ['features.explorerEditorTabs', 'features.markdownPanelPreview', 'features.panelSourceSplit']) {
            const def = getAdminSettingDefinition(key)!;
            expect(def.ui).toMatchObject({ tab: 'appearance', group: 'editorFiles', badge: 'experimental' });
            expect(def.default, key).toBe(true);
            expect(def.runtime, key).toBe('live');
            expect(buildRuntimeFeatureFlags({})[def.runtimeFlag!], key).toBe(true);
        }
        expect(FEATURE_CARD_GROUPS.find(g => g.id === 'editorNotes')?.heading).toBe('Notes Editor');
    });

    // Appearance owns every UI-only toggle, grouped under three headings; each
    // appearance group is used only on Appearance so its rows never split.
    it('groups every Appearance toggle under the interface headings', () => {
        const appearanceDefs = uiDefs.filter(d => getFeatureSettingTab(d) === 'appearance');
        const byGroup: Record<string, string[]> = {};
        for (const def of appearanceDefs) (byGroup[def.ui!.group] ??= []).push(def.key);
        expect(Object.keys(byGroup).sort()).toEqual(['editorFiles', 'uiChat', 'uiGeneral']);
        for (const group of ['editorFiles', 'uiChat', 'uiGeneral'] as const) {
            expect(getFeatureCardSettings(group).every(d => getFeatureSettingTab(d) === 'appearance'), group).toBe(true);
        }
        expect(getFeatureCardSettings('uiChat').map(d => d.key)).toEqual([
            'features.composerWordHint',
            'features.chatFolders',
            'features.repoGroupAggregatedChats',
            'features.sentinelResultCards',
            'features.commitChatLens',
            'features.commitChatLensDormantMode',
            'voice.enabled',
            'voice.engine',
            'voice.model',
        ]);
        expect(FEATURE_CARD_GROUPS.filter(g => ['uiGeneral', 'uiChat', 'editorFiles'].includes(g.id)).map(g => g.heading))
            .toEqual(['Layout & Navigation', 'Chat Interface', 'Editors & Files']);
        // Dependent rows stay on the same tab as their parent toggle.
        expect(getFeatureSettingTab(getAdminSettingDefinition('features.commitChatLensDormantMode')!)).toBe('appearance');
    });

    // Teams-only feature settings live on Connectors → Teams; moving them must
    // not change their keys, defaults, live runtime or badges.
    it('keeps exactly the Teams-only settings on the Teams page with unchanged contracts', () => {
        const teamsDefs = uiDefs.filter(d => getFeatureSettingTab(d) === 'teams');
        // Order is not part of the contract: rows render by ui.order (asserted per group elsewhere).
        expect(sortRowsByKey(teamsDefs.map(d => [d.key, d.default, d.runtime, d.runtimeFlag, d.ui!.badge]))).toEqual(sortRowsByKey([
            ['features.teamsBridgeObservability', false, 'live', 'teamsBridgeObservabilityEnabled', 'experimental'],
            ['features.teamsAiAnswerRelay', true, 'live', 'teamsAiAnswerRelayEnabled', 'experimental'],
            ['features.teamsMessageReaction', false, 'live', 'teamsMessageReactionEnabled', 'experimental'],
            ['features.teamsOutboundCompliance', false, 'live', undefined, undefined],
            ['teamsOutboundCompliance.prompt', '', 'live', undefined, undefined],
            ['teamsRouting.workspaceId', '', 'live', undefined, undefined],
            ['features.teamsIc3OwnCommands', false, 'live', undefined, 'experimental'],
            ['teamsIc3OwnCommands.workspaceId', '', 'live', undefined, undefined],
            ['features.teamsReactionDelegation', false, 'live', undefined, 'experimental'],
            ['teamsReactionDelegation.workspaceId', '', 'live', undefined, undefined],
            ['teamsReactionDelegation.dispatcherSkill', '', 'live', undefined, undefined],
        ]));
        expect(uiDefs.filter(d => /^features\.teams/.test(d.key)).map(d => d.key).sort())
            .toEqual(teamsDefs.filter(d => d.key.startsWith('features.')).map(d => d.key).sort());
        expect(uiDefs.filter(d => getFeatureSettingTab(d) === 'integrations').some(d => /teams/i.test(d.key))).toBe(false);
    });

    it('allows repo groups in the Teams command workspace selector', () => {
        expect(getAdminSettingDefinition('teamsIc3OwnCommands.workspaceId')?.ui?.control)
            .toEqual({ type: 'workspace', includeRepoGroups: true });
    });

    // Browser-related settings live on Admin → Browser; moving them must not
    // change their keys, defaults, opt-in absent fallbacks, live runtime,
    // runtime flags or badges, and no browser setting may stay elsewhere.
    it('keeps exactly the browser settings on the Browser page with unchanged contracts', () => {
        const browserDefs = uiDefs.filter(d => getFeatureSettingTab(d) === 'browser');
        expect(sortRowsByKey(browserDefs.map(d => [d.key, d.ui!.group, d.default, d.absentFallback, d.runtime, d.runtimeFlag, d.ui!.badge, d.ui!.testId]))).toEqual(sortRowsByKey([
            ['browserControl.enabled', 'browserAutomation', false, undefined, 'live', 'browserControlEnabled', 'experimental', 'toggle-browser-control-enabled'],
            ['browserControl.framesEnabled', 'browserAutomation', true, undefined, 'live', 'browserFrameControlEnabled', 'experimental', 'toggle-browser-frame-control-enabled'],
            ['browserControl.richPasteEnabled', 'browserAutomation', true, undefined, 'live', 'browserRichPasteEnabled', 'experimental', 'toggle-browser-rich-paste-enabled'],
            ['browserControl.backgroundEnabled', 'browserAutomation', true, undefined, 'live', 'browserBackgroundControlEnabled', 'experimental', 'toggle-browser-background-control-enabled'],
            ['browserControl.humanTakeoverEnabled', 'browserAutomation', false, undefined, 'live', 'browserHumanTakeoverEnabled', 'experimental', 'toggle-browser-human-takeover-enabled'],
            ['browserControl.navigationApprovalEnabled', 'browserAutomation', true, undefined, 'live', 'browserNavigationApprovalEnabled', 'experimental', 'toggle-browser-navigation-approval-enabled'],
            ['browserControl.cursorOverlayEnabled', 'browserAutomation', true, undefined, 'live', 'browserCursorOverlayEnabled', 'experimental', 'toggle-browser-cursor-overlay-enabled'],
            ['browserControl.demoRecordingEnabled', 'browserAutomation', false, undefined, 'live', 'browserDemoRecordingEnabled', 'experimental', 'toggle-browser-demo-recording-enabled'],
            ['browserControl.annotationEnabled', 'browserAutomation', true, undefined, 'live', 'browserAnnotationEnabled', undefined, 'toggle-browser-annotation-enabled'],
            ['features.htmlPageTab', 'browserPages', true, undefined, 'live', 'htmlPageTabEnabled', undefined, 'toggle-html-page-tab-enabled'],
            ['features.browserTabShortcuts', 'browserPages', true, undefined, 'live', 'browserTabShortcutsEnabled', 'experimental', 'toggle-browser-tab-shortcuts-enabled'],
            ['features.chatScopedBrowserTabs', 'browserPages', false, undefined, 'live', 'chatScopedBrowserTabsEnabled', 'experimental', 'toggle-chat-scoped-browser-tabs-enabled'],
            ['features.browserFavorites', 'browserPages', false, undefined, 'live', 'browserFavoritesEnabled', 'experimental', 'toggle-browser-favorites-enabled'],
            ['features.browserSearchEngine', 'browserPages', 'off', undefined, 'live', 'browserSearchEngine', undefined, 'select-browser-search-engine'],
            ['features.sensitiveInput', 'browserAutomation', false, undefined, 'live', undefined, 'experimental', 'toggle-sensitive-input-enabled'],
        ]));
        expect(getFeatureCardSettings('browserAutomation').map(d => d.key)).toEqual(['browserControl.enabled', 'browserControl.framesEnabled', 'browserControl.richPasteEnabled', 'browserControl.backgroundEnabled', 'browserControl.navigationApprovalEnabled', 'browserControl.humanTakeoverEnabled', 'browserControl.cursorOverlayEnabled', 'browserControl.demoRecordingEnabled', 'browserControl.annotationEnabled', 'features.sensitiveInput']);
        expect(getAdminSettingDefinition('browserControl.framesEnabled')?.ui?.dependsOn).toBe('browserControl.enabled');
        expect(getAdminSettingDefinition('browserControl.backgroundEnabled')?.ui?.dependsOn).toBe('browserControl.enabled');
        expect(getAdminSettingDefinition('browserControl.navigationApprovalEnabled')?.ui?.dependsOn).toBe('browserControl.enabled');
        expect(getAdminSettingDefinition('browserControl.humanTakeoverEnabled')?.ui?.dependsOn).toBe('browserControl.enabled');
        // Demo recording is human-driven, so it does not depend on AI browser control.
        expect(getAdminSettingDefinition('browserControl.demoRecordingEnabled')?.ui?.dependsOn).toBeUndefined();
        expect(getAdminSettingDefinition('browserControl.annotationEnabled')?.ui?.dependsOn).toBeUndefined();
        expect(getFeatureCardSettings('browserPages').map(d => d.key)).toEqual(['features.htmlPageTab', 'features.browserTabShortcuts', 'features.chatScopedBrowserTabs', 'features.browserFavorites', 'features.browserSearchEngine']);
        expect(buildRuntimeFeatureFlags({ features: { panelReopenClosedTab: false } } as never)).not.toHaveProperty('panelReopenClosedTabEnabled');
        expect(FEATURE_CARD_GROUPS.filter(g => g.id.startsWith('browser')).map(g => g.heading)).toEqual(['AI Browser Control', 'Pages & Previews']);
        expect(uiDefs.filter(d => getFeatureSettingTab(d) !== 'browser' && /browser/i.test(`${d.key} ${d.ui!.label}`)).map(d => d.key)).toEqual([]);
    });

    it('places every ui setting on a valid settings tab', () => {
        for (const def of uiDefs) {
            expect(FEATURE_SETTING_TABS, def.key).toContain(getFeatureSettingTab(def));
        }
    });

    it('matches the expected placement for every ui setting', () => {
        const actual = Object.fromEntries(uiDefs.map(d => [d.key, getFeatureSettingTab(d)]));
        expect(actual).toEqual(EXPECTED_TABS);
    });

    it('defaults a ui setting without a tab to features', () => {
        const def: AdminSettingDefinition = {
            key: 'x.enabled', value: { kind: 'boolean' }, default: false, runtime: 'live',
            ui: { group: 'dashboard', order: 1, label: 'X', hint: '', testId: 'x' },
        };
        expect(getFeatureSettingTab(def)).toBe('features');
    });

    it('filters getFeatureCardSettings by tab', () => {
        const aiModesOnAi = getFeatureCardSettings('aiModes', 'ai').map(d => d.key);
        expect(aiModesOnAi).toContain('ralph.enabled');
        expect(aiModesOnAi).not.toContain('features.chatStyleSelector');
        expect(getFeatureCardSettings('aiModes', 'features')).toEqual([]);
        expect(getFeatureCardSettings('aiModes').length).toBeGreaterThan(aiModesOnAi.length);
    });
});
