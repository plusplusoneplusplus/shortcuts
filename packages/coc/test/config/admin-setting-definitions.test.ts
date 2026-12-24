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
import { ADMIN_SETTING_DEFINITIONS, ADMIN_SETTING_KEYS, FEATURE_CARD_GROUPS, NAMESPACED_ADMIN_SETTING_KEYS, getConfigValueAtPath, setConfigValueAtPath, getAdminSettingDefinition, getFeatureCardSettings, getFeatureSettingTab, type FeatureSettingTab, readAdminSettingValue, buildRuntimeFeatureFlags, validateAdminSettingValue, applyAdminSettingValue, type AdminSettingDefinition } from '@plusplusoneplusplus/coc-shared/coc';
import { ADMIN_SETTING_KEYS as ADMIN_EDITABLE_KEYS } from '@plusplusoneplusplus/coc-native';
import { CLIConfigSchema } from '../helpers/config-rules';
import { CONFIG_SOURCE_KEYS, DEFAULT_CONFIG, mergeConfig } from '../../src/config';
import { type CLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { sourceOf } from '../helpers/config-rules';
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
            expect(sourceOf(key, {} as CLIConfig)).toBe('default');
            const sample = validSample(def);
            expect(sourceOf(key, nestedConfigWith(key, sample))).toBe('file');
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
            const control = def.ui!.control?.type;
            const prefix = control === 'textarea' ? 'textarea-' : control === 'text' || control === 'number' ? 'input-' : control ? 'select-' : 'toggle-';
            expect(def.ui!.testId.startsWith(prefix), `${def.key} testId should start with '${prefix}'`).toBe(true);
        }
    });

    it('keeps hints short and leaves the default to the admin row chip', () => {
        for (const def of uiDefs) {
            expect(def.ui!.hint, def.key).not.toMatch(/\b(enabled|disabled|on|off|hidden) by default\b/i);
            expect(def.ui!.hint.length, def.key).toBeLessThanOrEqual(400);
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
});

describe('feature toggle settings-tab placement', () => {
    const EXPECTED_TABS: Record<string, FeatureSettingTab> = {
        // AI behavior
        'cron.enabled': 'ai',
        'plugins.enabled': 'ai',
        'LLMToolSystemOne.enabled': 'ai',
        'ralph.enabled': 'ai',
        'dangerousCommandGuard.enabled': 'ai',
        'effortLevels.enabled': 'ai',
        'copilot.transformTransport': 'ai',
        'codex.backgroundCompaction': 'ai',
        'features.gitWorktreeExecution': 'ai',
        // Chat (functional chat behavior only; chat UI lives on Appearance)
        'features.chatPad': 'chat',
        'chat.orchestratorAutoCompactTokens': 'chat',
        'chat.orchestratorThreadAutoCompactTokens': 'chat',
        'chat.usageLimitAutoRetry': 'chat',
        'chat.restartAutoResume': 'chat',
        'chat.resolvedThreadArchive.enabled': 'chat',
        'chat.resolvedThreadArchive.days': 'chat',
        'chat.threadResultBatching.enabled': 'chat',
        'chat.threadResultBatching.windowSeconds': 'chat',
        'chat.threadResultBatching.maxWaitSeconds': 'chat',
        // Appearance — every UI-only preference and feature toggle
        'myWork.enabled': 'appearance',
        'myWork.todayView': 'appearance',
        'features.repoGroupAggregatedChats': 'appearance',
        'features.commitChatLens': 'appearance',
        'features.commitChatLensDormantMode': 'appearance',
        'vimNavigation.enabled': 'appearance',
        'features.projectsShell': 'appearance',
        'features.browserSearchEngine': 'browser',
        // Connectors → Teams (Messages on/off card first)
        'features.botManagedConversations': 'teams',
        'features.teamsMessages': 'teamsMessages',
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
        // Integrations
        'mcpOauth.enabled': 'integrations',
        'features.mcpServer': 'integrations',
        'mcpOauth.autoRefresh.enabled': 'integrations',
        // Code & tools (module/tool-level toggles stay)
        'kusto.enabled': 'features',
        'terminal.enabled': 'features',
        'pullRequests.autoRepairProjectThreads': 'features',
        'serve.devTunnelPhonePortEnabled': 'server',
        'canvasExtensions.enabled': 'features',
        'browserControl.navigationApprovalEnabled': 'browser',
        'browserControl.enabled': 'browser',
        'browserControl.humanTakeoverEnabled': 'browser',
        'browserControl.cursorOverlayEnabled': 'browser',
        'browserControl.demoRecordingEnabled': 'browser',
        'browserControl.serverBrowserEnabled': 'browser',
        'browserControl.shareSignInEnabled': 'browser',
        'browserControl.appPreviewEnabled': 'browser',
        'browserControl.openPagesEnabled': 'browser',
        'features.sensitiveInput': 'browser',
        'sandboxes.location': 'sandboxes',
        'sandboxes.hostEnabled': 'sandboxes',
        'sandboxes.maxSandboxes': 'sandboxes',
        'sandboxes.idleDays': 'sandboxes',
        'sandboxes.maxPerRepo': 'sandboxes',
        'sandboxes.repoLimits': 'sandboxes',
        'sandboxes.minFreeGb': 'sandboxes',
        'sandboxes.maxBusy': 'sandboxes',
        'sandboxes.minFreeMemoryGb': 'sandboxes',
        'sandboxes.diskWarningsEnabled': 'sandboxes',
        'sandboxes.diskWarningMinFreeGb': 'sandboxes',
        'sandboxes.diskWarningMaxSandboxGb': 'sandboxes',
    'sandboxes.prewarm': 'sandboxes',
        'sandboxes.wslEnabled': 'sandboxes',
        'sandboxes.wslDistro': 'sandboxes',
        // Voice — its own Admin page
        'voice.enabled': 'voice',
        'voice.sounds': 'voice',
        'voice.aiFixes': 'voice',
        'voice.engine': 'voice',
        'features.repoGroupExclusiveWriter': 'features',
    };

    const uiDefs = ADMIN_SETTING_DEFINITIONS.filter(d => d.ui);

    // Appearance owns every UI-only toggle, grouped under these headings; each
    // appearance group is used only on Appearance so its rows never split.
    it('groups every Appearance toggle under the interface headings', () => {
        const appearanceDefs = uiDefs.filter(d => getFeatureSettingTab(d) === 'appearance');
        const byGroup: Record<string, string[]> = {};
        for (const def of appearanceDefs) (byGroup[def.ui!.group] ??= []).push(def.key);
        expect(Object.keys(byGroup).sort()).toEqual(['dashboard', 'uiChat', 'uiGeneral']);
        for (const group of ['uiChat', 'uiGeneral'] as const) {
            expect(getFeatureCardSettings(group).every(d => getFeatureSettingTab(d) === 'appearance'), group).toBe(true);
        }
        expect(getFeatureCardSettings('uiChat').map(d => d.key)).toEqual([
            'features.repoGroupAggregatedChats',
            'features.commitChatLens',
            'features.commitChatLensDormantMode',
        ]);
        expect(FEATURE_CARD_GROUPS.filter(g => ['uiGeneral', 'uiChat'].includes(g.id)).map(g => g.heading))
            .toEqual(['Layout', 'Chat list & review chat']);
        // Dependent rows stay on the same tab as their parent toggle.
        expect(getFeatureSettingTab(getAdminSettingDefinition('features.commitChatLensDormantMode')!)).toBe('appearance');
    });

    // Voice dictation has its own Admin → Voice page; the model is picked by
    // that page's download list, not a registry select.
    it('puts the voice toggles on the Voice page', () => {
        expect(uiDefs.filter(d => getFeatureSettingTab(d) === 'voice').map(d => d.key)).toEqual(['voice.enabled', 'voice.sounds', 'voice.aiFixes', 'voice.engine']);
        expect(getAdminSettingDefinition('voice.model')?.ui).toBeUndefined();
    });

    // Teams-only feature settings live on Connectors → Teams; moving them must
    // not change their keys, defaults, live runtime or badges.
    it('keeps exactly the Teams-only settings on the Teams page with unchanged contracts', () => {
        const teamsDefs = uiDefs.filter(d => getFeatureSettingTab(d) === 'teams' || getFeatureSettingTab(d) === 'teamsMessages');
        // Order is not part of the contract: rows render by ui.order (asserted per group elsewhere).
        expect(sortRowsByKey(teamsDefs.map(d => [d.key, d.default, d.runtime, d.runtimeFlag, d.ui!.badge]))).toEqual(sortRowsByKey([
            ['features.teamsMessages', true, 'live', undefined, undefined],
            ['features.teamsBridgeObservability', false, 'live', 'teamsBridgeObservabilityEnabled', 'experimental'],
            ['features.teamsAiAnswerRelay', true, 'live', 'teamsAiAnswerRelayEnabled', 'experimental'],
            ['features.botManagedConversations', false, 'live', 'botManagedConversationsEnabled', 'experimental'],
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
            .toEqual(teamsDefs.filter(d => d.key.startsWith('features.teams')).map(d => d.key).sort());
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
            ['browserControl.humanTakeoverEnabled', 'browserAutomation', false, undefined, 'live', 'browserHumanTakeoverEnabled', 'experimental', 'toggle-browser-human-takeover-enabled'],
            ['browserControl.navigationApprovalEnabled', 'browserAutomation', true, undefined, 'live', 'browserNavigationApprovalEnabled', 'experimental', 'toggle-browser-navigation-approval-enabled'],
            ['browserControl.cursorOverlayEnabled', 'browserAutomation', true, undefined, 'live', 'browserCursorOverlayEnabled', 'experimental', 'toggle-browser-cursor-overlay-enabled'],
            ['browserControl.demoRecordingEnabled', 'browserAutomation', false, undefined, 'live', 'browserDemoRecordingEnabled', 'experimental', 'toggle-browser-demo-recording-enabled'],
            ['browserControl.serverBrowserEnabled', 'browserAutomation', false, undefined, 'live', 'serverBrowserEnabled', 'experimental', 'toggle-server-browser-enabled'],
            ['browserControl.shareSignInEnabled', 'browserAutomation', false, undefined, 'live', 'browserShareSignInEnabled', 'experimental', 'toggle-browser-share-sign-in-enabled'],
            ['browserControl.appPreviewEnabled', 'browserAutomation', false, undefined, 'live', 'browserAppPreviewEnabled', 'experimental', 'toggle-browser-app-preview-enabled'],
            ['browserControl.openPagesEnabled', 'browserAutomation', true, undefined, 'live', undefined, 'experimental', 'toggle-browser-open-pages-enabled'],
            ['features.browserSearchEngine', 'browserPages', 'off', undefined, 'live', 'browserSearchEngine', undefined, 'select-browser-search-engine'],
            ['features.sensitiveInput', 'browserAutomation', false, undefined, 'live', undefined, 'experimental', 'toggle-sensitive-input-enabled'],
        ]));
        expect(getFeatureCardSettings('browserAutomation').map(d => d.key)).toEqual(['browserControl.enabled', 'browserControl.navigationApprovalEnabled', 'browserControl.humanTakeoverEnabled', 'browserControl.cursorOverlayEnabled', 'browserControl.demoRecordingEnabled', 'browserControl.serverBrowserEnabled', 'browserControl.shareSignInEnabled', 'browserControl.appPreviewEnabled', 'features.sensitiveInput', 'browserControl.openPagesEnabled']);
        expect(getAdminSettingDefinition('browserControl.navigationApprovalEnabled')?.ui?.dependsOn).toBe('browserControl.enabled');
        expect(getAdminSettingDefinition('browserControl.humanTakeoverEnabled')?.ui?.dependsOn).toBe('browserControl.enabled');
        expect(getAdminSettingDefinition('browserControl.serverBrowserEnabled')?.ui?.dependsOn).toBe('browserControl.enabled');
        expect(getAdminSettingDefinition('browserControl.shareSignInEnabled')?.ui?.dependsOn).toBe('browserControl.serverBrowserEnabled');
        expect(getAdminSettingDefinition('browserControl.openPagesEnabled')?.ui?.dependsOn).toBe('browserControl.enabled');
        // Demo recording is human-driven, so it does not depend on AI browser control.
        expect(getAdminSettingDefinition('browserControl.demoRecordingEnabled')?.ui?.dependsOn).toBeUndefined();
        expect(getFeatureCardSettings('browserPages').map(d => d.key)).toEqual(['features.browserSearchEngine']);
        expect(buildRuntimeFeatureFlags({ features: { panelReopenClosedTab: false } } as never)).not.toHaveProperty('panelReopenClosedTabEnabled');
        expect(FEATURE_CARD_GROUPS.filter(g => g.id.startsWith('browser')).map(g => g.heading)).toEqual(['AI Browser Control', 'Pages & search']);
        expect(uiDefs.filter(d => getFeatureSettingTab(d) !== 'browser' && /browser/i.test(`${d.key} ${d.ui!.label}`)).map(d => d.key)).toEqual([]);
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
        expect(getFeatureCardSettings('aiModes', 'features')).toEqual([]);
        expect(getFeatureCardSettings('aiModes').length).toBeGreaterThan(aiModesOnAi.length);
    });
});
