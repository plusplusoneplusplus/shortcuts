/**
 * Admin Setting Definitions — single source of truth for admin-editable config.
 *
 * ONE entry here drives everything derived elsewhere:
 *   - PUT /api/admin/config validation + merge      (server/admin/admin-config-fields.ts)
 *   - config-file schema validation                 (config/schema.ts)
 *   - resolved-config merge + source tracking       (config/namespace-registry.ts)
 *   - runtime dashboard feature flags + SPA embed   (server/config/runtime-config-handler.ts, server/index.ts)
 *   - the admin Features card UI                    (server/spa/client/react/admin/AdminPanel.tsx)
 *   - the generic contract test suite               (test/config/admin-setting-definitions.test.ts)
 *
 * To add a new admin-exposed setting:
 *   1. Add the field to CLIConfig / ResolvedCLIConfig and DEFAULT_CONFIG in config.ts
 *      (compile-time shape + default; a contract test enforces consistency).
 *   2. Add ONE definition entry below. Set `ui` to surface it on the admin
 *      Features card, and `runtimeFlag` to expose it to the dashboard SPA.
 *   3. Only if `runtimeFlag` is set: add the flag to RuntimeDashboardConfig.features
 *      in coc-client/src/contracts/admin.ts (cross-package type).
 *
 * This module must stay free of Node and zod imports — it is bundled into the
 * dashboard SPA client.
 */

import { CHAT_STYLES } from '@plusplusoneplusplus/coc-client';
import {
    normalizeChatStylePromptOverrides,
    validateChatStylePromptOverrides,
} from './chat-style-prompts';
import type { CLIConfig } from '../config';

/** Runtime behavior classification for admin-editable config fields. */
export type AdminConfigFieldRuntime = 'live' | 'reloadable' | 'restartRequired';

// ── value specs ───────────────────────────────────────────────────────────────

export type AdminSettingValueSpec =
    | { kind: 'boolean' }
    | {
        kind: 'string';
        nonEmpty?: boolean;
        maxLength?: number;
        /** Accept null/undefined; applying null clears the stored value. */
        nullable?: boolean;
        /** Applying '' also clears the stored value (requires nullable). */
        clearOnEmpty?: boolean;
        /** Validation error message override. */
        message?: string;
    }
    | {
        kind: 'number';
        integer?: boolean;
        /** Exclusive lower bound (value must be strictly greater). */
        gt?: number;
        min?: number;
        max?: number;
        /** Accept null; applying null clears the stored value. */
        nullable?: boolean;
        /** Validation error message override. */
        message?: string;
    }
    | {
        kind: 'enum';
        values: readonly string[];
        /** Accept null/undefined; applying null clears the stored value. */
        nullable?: boolean;
        /** Validation error message override. */
        message?: string;
    }
    | {
        kind: 'custom';
        validate: (value: unknown) => string | undefined;
    };

// ── UI specs (admin Features card) ────────────────────────────────────────────

export type FeatureGroupId = 'dashboard' | 'uiGeneral' | 'uiChat' | 'editorFiles' | 'editorNotes' | 'devTools' | 'workItems' | 'aiModes' | 'review' | 'infrastructure' | 'sentinelMode' | 'sentinelTodos' | 'sentinelMessaging' | 'browserAutomation' | 'browserPages' | 'teamsBridge' | 'teamsOwnCommands' | 'teamsReactionDelegation' | 'teamsOutboundCompliance';

export interface FeatureGroupSpec {
    id: FeatureGroupId;
    heading: string;
    testId: string;
}

/** Ordered groups rendered in the admin Features card. */
export const FEATURE_CARD_GROUPS: readonly FeatureGroupSpec[] = [
    { id: 'dashboard', heading: 'Dashboard Modules', testId: 'feature-group-dashboard' },
    { id: 'uiGeneral', heading: 'Layout & Navigation', testId: 'feature-group-ui-general' },
    { id: 'uiChat', heading: 'Chat Interface', testId: 'feature-group-ui-chat' },
    { id: 'editorFiles', heading: 'Editors & Files', testId: 'feature-group-editor-files' },
    { id: 'editorNotes', heading: 'Notes Editor', testId: 'feature-group-editor-notes' },
    { id: 'devTools', heading: 'Development Tools', testId: 'feature-group-dev-tools' },
    { id: 'workItems', heading: 'Work Items', testId: 'feature-group-work-items' },
    { id: 'aiModes', heading: 'AI Execution Modes', testId: 'feature-group-ai-modes' },
    { id: 'sentinelMode', heading: 'Mode & Results', testId: 'feature-group-sentinel-mode' },
    { id: 'sentinelTodos', heading: 'To-do & PR Outcomes', testId: 'feature-group-sentinel-todos' },
    { id: 'sentinelMessaging', heading: 'Messaging', testId: 'feature-group-sentinel-messaging' },
    { id: 'review', heading: 'Code Review & Collaboration', testId: 'feature-group-review' },
    { id: 'infrastructure', heading: 'Infrastructure', testId: 'feature-group-infrastructure' },
    { id: 'browserAutomation', heading: 'AI Browser Control', testId: 'feature-group-browser-automation' },
    { id: 'browserPages', heading: 'Pages & Previews', testId: 'feature-group-browser-pages' },
    { id: 'teamsBridge', heading: 'Teams channel bridge', testId: 'feature-group-teams-bridge' },
    { id: 'teamsOwnCommands', heading: 'IC3 @coc own commands', testId: 'feature-group-teams-own-commands' },
    { id: 'teamsReactionDelegation', heading: 'Reaction delegation', testId: 'feature-group-teams-reaction-delegation' },
    { id: 'teamsOutboundCompliance', heading: 'Outbound compliance', testId: 'feature-group-teams-outbound-compliance' },
];

export type AdminSettingBadge = 'restart' | 'experimental' | 'preview';

/**
 * Admin page a registry toggle is rendered on. Every id except `'teams'` and
 * `'browser'` mirrors the matching SPA Configure → Settings `SettingsSubTab`;
 * `'teams'` is the Connectors → Teams page and `'browser'` the Admin → Browser
 * page. Kept local so this module stays free of SPA imports.
 */
export type FeatureSettingTab = 'ai' | 'chat' | 'sentinel' | 'appearance' | 'editors' | 'features' | 'integrations' | 'teams' | 'browser';

export const FEATURE_SETTING_TABS: readonly FeatureSettingTab[] = ['ai', 'chat', 'sentinel', 'appearance', 'editors', 'features', 'integrations', 'teams', 'browser'];

export interface AdminSettingUiSpec {
    /** Settings tab the row renders on. Defaults to `'features'` when omitted. */
    tab?: FeatureSettingTab;
    group: FeatureGroupId;
    /** Render order within the group (ascending). */
    order: number;
    label: string;
    hint: string;
    badge?: AdminSettingBadge;
    /** Only render when this other (boolean) setting is currently on. */
    dependsOn?: string;
    /** Defaults to a toggle when omitted. */
    control?: { type: 'select'; options: readonly { value: string; label: string }[] } | { type: 'workspace'; includeRepoGroups?: boolean } | { type: 'skill'; workspaceKey: string } | { type: 'textarea' };
    testId: string;
}

// ── definition ────────────────────────────────────────────────────────────────

export interface AdminSettingDefinition {
    /** Flat dot-notation key used in PUT /api/admin/config, e.g. 'cron.enabled'. */
    key: string;
    value: AdminSettingValueSpec;
    /** Resolved default — must match DEFAULT_CONFIG (enforced by contract test). */
    default: unknown;
    /** Runtime behavior: 'live' (immediate), 'reloadable', or 'restartRequired'. */
    runtime: AdminConfigFieldRuntime;
    /**
     * Value assumed when the config object has no value at `key`.
     * Used by the runtime feature-flag builder and the admin UI loader.
     * Defaults to `default`; override only for bootstrap-conservative flags
     * that must read as off/legacy when absent from a partial config.
     */
    absentFallback?: unknown;
    /**
     * Property name in RuntimeDashboardConfig.features. When set, the value is
     * exposed to the dashboard SPA (embedded bootstrap + GET /api/config/runtime).
     */
    runtimeFlag?: string;
    /**
     * Skip the generic resolved-config merge for this key — a hand-written
     * namespace descriptor in namespace-registry.ts owns its resolution.
     */
    customMerge?: boolean;
    /**
     * Rewrite an already-validated value before it is persisted. Lets a
     * structured setting drop cleared/blank members so the config file only
     * ever holds real values.
     */
    normalize?: (value: unknown) => unknown;
    /** Admin Features card exposure. Omit for settings rendered bespoke elsewhere. */
    ui?: AdminSettingUiSpec;
}

// ── path helpers ──────────────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Read the value at a dot-notation path, or undefined when absent. */
export function getConfigValueAtPath(config: unknown, key: string): unknown {
    let current: unknown = config;
    for (const segment of key.split('.')) {
        if (!isPlainObject(current)) return undefined;
        current = current[segment];
    }
    return current;
}

/** Write a value at a dot-notation path, creating intermediate objects. */
export function setConfigValueAtPath(config: Record<string, unknown>, key: string, value: unknown): void {
    const segments = key.split('.');
    let current: Record<string, unknown> = config;
    for (const segment of segments.slice(0, -1)) {
        if (!isPlainObject(current[segment])) {
            current[segment] = {};
        }
        current = current[segment] as Record<string, unknown>;
    }
    current[segments[segments.length - 1]] = value;
}

/** Delete the value at a dot-notation path. No-op when a container is absent. */
export function deleteConfigValueAtPath(config: Record<string, unknown>, key: string): void {
    const segments = key.split('.');
    let current: unknown = config;
    for (const segment of segments.slice(0, -1)) {
        if (!isPlainObject(current)) return;
        current = current[segment];
    }
    if (isPlainObject(current)) {
        delete current[segments[segments.length - 1]];
    }
}

// ── validation / apply derivation ─────────────────────────────────────────────

function numberMessage(key: string, spec: Extract<AdminSettingValueSpec, { kind: 'number' }>): string {
    if (spec.message) return spec.message;
    let base: string;
    if (spec.integer && spec.min !== undefined && spec.max !== undefined) {
        base = `${key} must be an integer between ${spec.min} and ${spec.max}`;
    } else if (spec.integer && spec.min !== undefined) {
        base = `${key} must be a positive integer (≥ ${spec.min})`;
    } else if (spec.gt !== undefined) {
        base = `${key} must be a number greater than ${spec.gt}`;
    } else {
        base = `${key} must be a number`;
    }
    return spec.nullable ? `${base}, or null to clear` : base;
}

function stringMessage(key: string, spec: Extract<AdminSettingValueSpec, { kind: 'string' }>): string {
    if (spec.message) return spec.message;
    let base: string;
    if (spec.nonEmpty) {
        base = `${key} must be a non-empty string`;
    } else if (spec.maxLength !== undefined) {
        base = `${key} must be a string of at most ${spec.maxLength} characters`;
    } else {
        base = `${key} must be a string`;
    }
    return spec.nullable ? `${base}, or null to clear` : base;
}

/** Validate a candidate value against a definition. Returns an error message or undefined. */
export function validateAdminSettingValue(def: AdminSettingDefinition, value: unknown): string | undefined {
    const spec = def.value;
    switch (spec.kind) {
        case 'boolean':
            return typeof value === 'boolean' ? undefined : `${def.key} must be a boolean`;
        case 'string': {
            if (spec.nullable && (value === null || value === undefined)) return undefined;
            const ok = typeof value === 'string'
                && (!spec.nonEmpty || value.length > 0)
                && (spec.maxLength === undefined || value.length <= spec.maxLength);
            return ok ? undefined : stringMessage(def.key, spec);
        }
        case 'number': {
            if (spec.nullable && (value === null || value === undefined)) return undefined;
            const ok = typeof value === 'number'
                && (!spec.integer || Number.isInteger(value))
                && (spec.gt === undefined || value > spec.gt)
                && (spec.min === undefined || value >= spec.min)
                && (spec.max === undefined || value <= spec.max);
            return ok ? undefined : numberMessage(def.key, spec);
        }
        case 'enum': {
            if (spec.nullable && (value === null || value === undefined)) return undefined;
            const ok = typeof value === 'string' && spec.values.includes(value);
            const base = spec.message ?? `${def.key} must be one of: ${spec.values.join(', ')}`;
            return ok ? undefined : (spec.nullable ? `${base}, or null to clear` : base);
        }
        case 'custom':
            return spec.validate(value);
    }
}

/** Whether applying this (already-validated) value clears the stored field. */
function clearsStoredValue(def: AdminSettingDefinition, value: unknown): boolean {
    const spec = def.value;
    if (spec.kind === 'number' && spec.nullable) return value === null;
    if (spec.kind === 'string' && spec.nullable) {
        return value === null || (spec.clearOnEmpty === true && value === '');
    }
    if (spec.kind === 'enum' && spec.nullable) return value === null;
    return false;
}

/** Write an (already-validated) value into the CLIConfig that will be persisted. */
export function applyAdminSettingValue(config: CLIConfig, def: AdminSettingDefinition, value: unknown): void {
    const target = config as unknown as Record<string, unknown>;
    if (clearsStoredValue(def, value)) {
        deleteConfigValueAtPath(target, def.key);
    } else {
        setConfigValueAtPath(target, def.key, def.normalize ? def.normalize(value) : value);
    }
}

// ── reading values back (runtime flags + admin UI) ────────────────────────────

/**
 * Read the current value for a setting from a (possibly partial) config object,
 * falling back to `absentFallback ?? default` when absent or invalid.
 */
export function readAdminSettingValue(def: AdminSettingDefinition, config: unknown): unknown {
    const raw = getConfigValueAtPath(config, def.key);
    if (raw !== undefined && validateAdminSettingValue(def, raw) === undefined) {
        return raw;
    }
    return def.absentFallback !== undefined ? def.absentFallback : def.default;
}

/**
 * Build the RuntimeDashboardConfig.features flags derived from the registry.
 * Flags not backed by an admin setting (e.g. gitCommitLookupEnabled) are added
 * by the caller.
 */
export function buildRuntimeFeatureFlags(config: unknown): Record<string, unknown> {
    const flags: Record<string, unknown> = {};
    for (const def of ADMIN_SETTING_DEFINITIONS) {
        if (def.runtimeFlag) {
            flags[def.runtimeFlag] = readAdminSettingValue(def, config);
        }
    }
    return flags;
}

// ── agentProviderRouting.auto custom validation ───────────────────────────────

const VALID_CONCRETE_PROVIDER_VALUES = ['copilot', 'codex', 'claude', 'opencode'] as const;

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isConcreteProvider(value: unknown): boolean {
    return typeof value === 'string' && (VALID_CONCRETE_PROVIDER_VALUES as readonly string[]).includes(value);
}

function validatePercent(value: unknown, key: string): string | undefined {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100
        ? undefined
        : `${key} must be an integer between 0 and 100`;
}

function validateAutoProviderRouting(value: unknown): string | undefined {
    if (!isObject(value)) {
        return 'agentProviderRouting.auto must be an object';
    }
    const rules = value.rules;
    if (rules !== undefined) {
        if (!Array.isArray(rules)) {
            return 'agentProviderRouting.auto.rules must be an array';
        }
        for (const [index, rule] of rules.entries()) {
            if (!isObject(rule)) {
                return `agentProviderRouting.auto.rules[${index}] must be an object`;
            }
            if (!isConcreteProvider(rule.provider)) {
                return `agentProviderRouting.auto.rules[${index}].provider must be one of: ${VALID_CONCRETE_PROVIDER_VALUES.join(', ')}`;
            }
            if (rule.enabled !== undefined && typeof rule.enabled !== 'boolean') {
                return `agentProviderRouting.auto.rules[${index}].enabled must be a boolean`;
            }
            if (rule.minimumRemainingPercent !== undefined) {
                const err = validatePercent(rule.minimumRemainingPercent, `agentProviderRouting.auto.rules[${index}].minimumRemainingPercent`);
                if (err) { return err; }
            }
            if (rule.weeklyGuard !== undefined) {
                if (!isObject(rule.weeklyGuard)) {
                    return `agentProviderRouting.auto.rules[${index}].weeklyGuard must be an object`;
                }
                if (rule.weeklyGuard.enabled !== undefined && typeof rule.weeklyGuard.enabled !== 'boolean') {
                    return `agentProviderRouting.auto.rules[${index}].weeklyGuard.enabled must be a boolean`;
                }
                if (rule.weeklyGuard.minimumRemainingPercent !== undefined) {
                    const err = validatePercent(rule.weeklyGuard.minimumRemainingPercent, `agentProviderRouting.auto.rules[${index}].weeklyGuard.minimumRemainingPercent`);
                    if (err) { return err; }
                }
            }
        }
    }
    if (value.fallbackProvider !== undefined && !isConcreteProvider(value.fallbackProvider)) {
        return `agentProviderRouting.auto.fallbackProvider must be one of: ${VALID_CONCRETE_PROVIDER_VALUES.join(', ')}`;
    }
    return undefined;
}

const DEFAULT_AUTO_PROVIDER_ROUTING = {
    rules: [
        { provider: 'claude', enabled: true, minimumRemainingPercent: 33, weeklyGuard: { enabled: true, minimumRemainingPercent: 33 } },
        { provider: 'codex', enabled: true, minimumRemainingPercent: 33, weeklyGuard: { enabled: true, minimumRemainingPercent: 33 } },
        { provider: 'copilot', enabled: true, minimumRemainingPercent: 10, weeklyGuard: { enabled: true, minimumRemainingPercent: 10 } },
    ],
    fallbackProvider: 'copilot',
} as const;

// ── shared value helpers ──────────────────────────────────────────────────────

const bool = (def: Omit<AdminSettingDefinition, 'value'>): AdminSettingDefinition => ({
    ...def,
    value: { kind: 'boolean' },
});

// ── the registry ──────────────────────────────────────────────────────────────

/**
 * All admin-editable config settings.
 *
 * `absentFallback` overrides encode today's bootstrap-conservative reads: these
 * flags read as off/legacy when a partial config lacks them, even though the
 * resolved default is on. Resolved configs always carry every field, so the
 * fallbacks only matter for partial configs (tests, legacy snapshots).
 */
export const ADMIN_SETTING_DEFINITIONS: readonly AdminSettingDefinition[] = [
    // ── AI execution ──────────────────────────────────────────────────────────
    {
        key: 'model',
        value: { kind: 'string', nonEmpty: true },
        default: undefined,
        runtime: 'live',
    },
    {
        // integer matches the file schema; the admin API previously accepted
        // decimals it could not re-load from disk.
        key: 'parallel',
        value: { kind: 'number', integer: true, gt: 0 },
        default: 5,
        runtime: 'live',
    },
    {
        key: 'timeout',
        value: { kind: 'number', gt: 0, nullable: true },
        default: undefined,
        runtime: 'live',
    },
    {
        // Idle (no streaming activity) budget, seconds. Blank means the
        // 1-hour SDK default; there is no "disabled" value.
        key: 'idleTimeout',
        value: { kind: 'number', gt: 0, nullable: true },
        default: undefined,
        runtime: 'live',
    },
    {
        key: 'output',
        value: { kind: 'enum', values: ['table', 'json', 'csv', 'markdown'] },
        default: 'table',
        runtime: 'live',
    },

    // ── display / UI ──────────────────────────────────────────────────────────
    bool({ key: 'showReportIntent', default: false, runtime: 'live' }),
    {
        key: 'toolCompactness',
        value: { kind: 'number', integer: true, min: 0, max: 3, message: 'toolCompactness must be 0, 1, 2, or 3' },
        default: 3,
        runtime: 'live',
    },
    {
        key: 'taskCardDensity',
        value: { kind: 'enum', values: ['compact', 'dense'], message: 'taskCardDensity must be "compact" or "dense"' },
        default: 'dense',
        runtime: 'live',
    },
    bool({ key: 'groupSingleLineMessages', default: true, runtime: 'live' }),

    // ── serve ─────────────────────────────────────────────────────────────────
    {
        key: 'serve.serverName',
        value: { kind: 'string', maxLength: 64, nullable: true, clearOnEmpty: true },
        default: undefined,
        runtime: 'live',
    },

    // ── chat ──────────────────────────────────────────────────────────────────
    bool({ key: 'chat.followUpSuggestions.enabled', default: true, runtime: 'live' }),
    {
        key: 'chat.followUpSuggestions.count',
        value: { kind: 'number', integer: true, min: 1, max: 5 },
        default: 3,
        runtime: 'live',
    },
    bool({ key: 'chat.askUser.enabled', default: true, runtime: 'live' }),
    {
        // Global system prompt injected into user-facing agent sessions across
        // all providers. Rendered bespoke on Admin -> System Prompts (no `ui`).
        // Live so edits apply without a server restart; nullable + clearOnEmpty
        // so saving an empty prompt clears the stored value.
        key: 'chat.globalSystemPrompt',
        value: { kind: 'string', nullable: true, clearOnEmpty: true },
        default: undefined,
        runtime: 'live',
    },

    // ── feature flags ─────────────────────────────────────────────────────────
    bool({
        key: 'terminal.enabled', default: true, runtime: 'restartRequired', runtimeFlag: 'terminalEnabled',
        ui: {
            group: 'devTools', order: 10, label: 'Terminal', badge: 'restart',
            hint: 'Web terminal for shell access to the server machine. Toggling requires a server restart.',
            testId: 'toggle-terminal-enabled',
        },
    }),
    bool({
        key: 'myWork.enabled', default: false, runtime: 'live', runtimeFlag: 'myWorkEnabled',
        ui: {
            group: 'dashboard', order: 20, label: 'My Work',
            hint: 'Personal landing page with action items and weekly summaries.',
            testId: 'toggle-mywork-enabled',
        },
    }),
    bool({
        key: 'myWork.todayView', default: false, runtime: 'live', runtimeFlag: 'myWorkTodayViewEnabled',
        ui: {
            group: 'dashboard', order: 21, label: 'My Work — Today view',
            hint: 'Actionable Today tab in My Work with checkbox toggling and quick-add.',
            testId: 'toggle-mywork-today-view-enabled',
        },
    }),
    bool({
        key: 'myLife.enabled', default: false, runtime: 'live', runtimeFlag: 'myLifeEnabled',
        ui: {
            group: 'dashboard', order: 30, label: 'My Life',
            hint: 'Personal page with goals, journal, and life admin.',
            testId: 'toggle-mylife-enabled',
        },
    }),
    bool({
        key: 'scratchpad.enabled', default: true, absentFallback: false, runtime: 'live', runtimeFlag: 'scratchpadEnabled',
        ui: {
            group: 'dashboard', order: 40, label: 'Scratchpad panel',
            hint: 'Bottom-split note editor inside the chat detail view.',
            testId: 'toggle-scratchpad-enabled',
        },
    }),
    {
        key: 'scratchpad.layout',
        value: { kind: 'enum', values: ['horizontal', 'vertical'], message: 'scratchpad.layout must be "horizontal" or "vertical"' },
        default: 'vertical',
        absentFallback: 'horizontal',
        runtime: 'live',
        runtimeFlag: 'scratchpadLayout',
        ui: {
            tab: 'appearance', group: 'uiGeneral', order: 50, label: 'Layout', dependsOn: 'scratchpad.enabled',
            hint: 'Split direction for conversation and scratchpad.',
            control: {
                type: 'select',
                options: [
                    { value: 'horizontal', label: 'Horizontal (top/bottom)' },
                    { value: 'vertical', label: 'Vertical (left/right)' },
                ],
            },
            testId: 'select-scratchpad-layout',
        },
    },
    bool({
        key: 'workflows.enabled', default: false, runtime: 'live', runtimeFlag: 'workflowsEnabled',
        ui: {
            group: 'devTools', order: 20, label: 'Workflows Tab',
            hint: 'YAML workflow runner tab in repo view.',
            testId: 'toggle-workflows-enabled',
        },
    }),
    bool({
        key: 'pullRequests.enabled', default: true, absentFallback: false, runtime: 'live', runtimeFlag: 'pullRequestsEnabled',
        ui: {
            group: 'devTools', order: 30, label: 'Pull Requests Tab',
            hint: 'Pull request list tab in repo view.',
            testId: 'toggle-pull-requests-enabled',
        },
    }),
    bool({
        key: 'pullRequests.suggestions', default: false, runtime: 'live', runtimeFlag: 'pullRequestsSuggestionsEnabled',
        ui: {
            group: 'devTools', order: 40, label: 'PR Review Suggestions', dependsOn: 'pullRequests.enabled',
            hint: "AI-ranked suggestions for which open PRs to review, based on your review history. Adds a 'For You' filter pill to the PR queue.",
            testId: 'toggle-pull-requests-suggestions-enabled',
        },
    }),
    bool({
        key: 'pullRequests.autoClassifyTeam', default: false, runtime: 'live', runtimeFlag: 'pullRequestsAutoClassifyTeamEnabled',
        ui: {
            group: 'devTools', order: 50, label: 'Auto-classify Team PRs', dependsOn: 'pullRequests.enabled',
            hint: 'Automatically queues lightweight diff classification for open Pull Requests tab Team roster PRs. Disabled by default.',
            testId: 'toggle-pull-requests-auto-classify-team-enabled',
        },
    }),
    bool({
        key: 'servers.enabled', default: true, absentFallback: false, runtime: 'live', runtimeFlag: 'serversEnabled',
        ui: {
            group: 'devTools', order: 60, label: 'Servers',
            hint: 'Multi-server connection manager (devtunnel).',
            testId: 'toggle-servers-enabled',
        },
    }),
    bool({
        key: 'showPlanDepTab', default: false, runtime: 'live', runtimeFlag: 'showPlanDepTab',
        ui: {
            group: 'devTools', order: 70, label: 'Show Plans (Dep.) tab',
            hint: 'Show the deprecated Plans/Tasks sub-tab in the repo view. Hidden by default — the tab and its data model are deprecated.',
            testId: 'toggle-show-plan-dep-tab',
        },
    }),
    bool({
        key: 'ralph.enabled', default: false, runtime: 'live', runtimeFlag: 'ralphEnabled',
        ui: {
            tab: 'ai', group: 'aiModes', order: 10, label: 'Ralph Mode', badge: 'experimental',
            hint: 'Autonomous iterative coding loop — stateless agents with fresh context per iteration.',
            testId: 'toggle-ralph-enabled',
        },
    }),
    bool({
        key: 'forEach.enabled', default: false, runtime: 'live', runtimeFlag: 'forEachEnabled',
        ui: {
            tab: 'ai', group: 'aiModes', order: 20, label: 'For Each Mode', badge: 'experimental',
            hint: 'Generate a reviewed item plan from New Chat, then run each item as a separate child chat. Disabled by default.',
            testId: 'toggle-for-each-enabled',
        },
    }),
    bool({
        key: 'mapReduce.enabled', default: false, runtime: 'live', runtimeFlag: 'mapReduceEnabled',
        ui: {
            tab: 'ai', group: 'aiModes', order: 30, label: 'Map Reduce Mode', badge: 'experimental',
            hint: 'Generate a reviewed map plan from New Chat, run items in parallel, then reduce outputs into one result. Disabled by default.',
            testId: 'toggle-map-reduce-enabled',
        },
    }),
    bool({
        key: 'sentinel.enabled', default: false, runtime: 'live', runtimeFlag: 'sentinelEnabled',
        ui: {
            tab: 'sentinel', group: 'sentinelMode', order: 32, label: 'Sentinel Mode', badge: 'experimental',
            hint: 'Show the Sentinel dispatcher mode in the dashboard chat picker. Phone threads always use it. Disabled by default.',
            testId: 'toggle-sentinel-enabled',
        },
    }),
    bool({
        key: 'features.sentinelTargetAutocomplete', default: true, runtime: 'live', runtimeFlag: 'sentinelTargetAutocompleteEnabled',
        ui: {
            tab: 'sentinel', group: 'sentinelMode', order: 32.15, label: 'Sentinel # target autocomplete', badge: 'experimental',
            hint: 'Select exact servers, repositories and repo groups as inline context in Sentinel messages. Selection grants no execution or delegation permission. Enabled by default.',
            testId: 'toggle-sentinel-target-autocomplete',
        },
    }),
    bool({
        key: 'features.sentinelNextSteps', default: true, runtime: 'live', runtimeFlag: 'sentinelNextStepsEnabled',
        ui: {
            tab: 'sentinel', group: 'sentinelMode', order: 32.1, label: 'Sentinel next steps', badge: 'experimental',
            hint: 'Optional next actions with click-to-send in Sentinel chats. Enabled by default.',
            testId: 'toggle-sentinel-next-steps',
        },
    }),
    bool({
        key: 'features.sentinelAdditionalInstructions', default: true, runtime: 'live', runtimeFlag: 'sentinelAdditionalInstructionsEnabled',
        ui: {
            tab: 'sentinel', group: 'sentinelMode', order: 32.2, label: 'Sentinel additional instructions', badge: 'experimental',
            hint: 'Edit per-chat additional instructions from a Sentinel chat\'s information menu. Saved text is added when context is first built or after the next compaction; built-in Sentinel rules are unchanged. Enabled by default.',
            testId: 'toggle-sentinel-additional-instructions-enabled',
        },
    }),
    bool({
        key: 'features.sentinelTodoDependencies', default: true, runtime: 'live', runtimeFlag: 'sentinelTodoDependenciesEnabled',
        ui: {
            tab: 'sentinel', group: 'sentinelTodos', order: 32.55, label: 'Sentinel To-do dependencies', badge: 'experimental',
            hint: 'Author explicit prerequisites in one Sentinel ledger. Readiness never grants execution authority. Enabled by default.',
            testId: 'toggle-sentinel-todo-dependencies-enabled',
        },
    }),
    bool({
        key: 'features.sentinelTodoCategories', default: true, runtime: 'live', runtimeFlag: 'sentinelTodoCategoriesEnabled',
        ui: {
            tab: 'sentinel', group: 'sentinelTodos', order: 32.565, label: 'Sentinel To-do categories', badge: 'experimental',
            hint: 'Workspace categories shared by every Sentinel chat. Enabled by default.',
            testId: 'toggle-sentinel-todo-categories-enabled',
        },
    }),
    bool({
        key: 'features.sentinelTodoDateTimeTriggers', default: true, runtime: 'live', runtimeFlag: 'sentinelTodoDateTimeTriggersEnabled',
        ui: {
            tab: 'sentinel', group: 'sentinelTodos', order: 32.57, label: 'Date/time overtures', badge: 'experimental',
            hint: 'Allow one-time dated overtures to wake their owning Sentinel. Does not authorize work. Enabled by default.',
            testId: 'toggle-sentinel-todo-date-time-triggers',
        },
    }),
    bool({
        key: 'features.sentinelPrOutcomeWake', default: true, runtime: 'live', runtimeFlag: 'sentinelPrOutcomeWakeEnabled',
        ui: {
            tab: 'sentinel', group: 'sentinelTodos', order: 32.58, label: 'Sentinel PR outcome wake', badge: 'experimental',
            hint: 'Review exact tracked delegated PR outcomes without granting repair or delegation authority. Enabled by default.',
            testId: 'toggle-sentinel-pr-outcome-wake-enabled',
        },
    }),
    bool({
        key: 'features.sentinelFollowUpResults', default: true, runtime: 'live', runtimeFlag: 'sentinelFollowUpResultsEnabled',
        ui: {
            tab: 'sentinel', group: 'sentinelTodos', order: 32.585, label: 'Sentinel follow-up results', badge: 'experimental',
            hint: 'Return the result of each message a Sentinel posts into an existing local chat as a review. Enabled by default.',
            testId: 'toggle-sentinel-follow-up-results-enabled',
        },
    }),
    bool({
        key: 'features.sentinelRemoteResults', default: true, runtime: 'live', runtimeFlag: 'sentinelRemoteResultsEnabled',
        ui: {
            tab: 'sentinel', group: 'sentinelTodos', order: 32.587, label: 'Sentinel remote results', badge: 'experimental',
            hint: 'Track new remote launches and follow-ups and queue their results in the originating Sentinel. This server polls the destination for receipts; the destination needs no connection back. Requires an up-to-date destination. Recovery continues when disabled. Enabled by default.',
            testId: 'toggle-sentinel-remote-results-enabled',
        },
    }),
    bool({
        key: 'features.sentinelTodoExternalReferences', default: true, runtime: 'live', runtimeFlag: 'sentinelTodoExternalReferencesEnabled',
        ui: {
            tab: 'sentinel', group: 'sentinelTodos', order: 32.59, label: 'Sentinel To-do external references', badge: 'experimental',
            hint: 'Display and edit PR, email and web links as references only. References never bind PR outputs or authorize work. Enabled by default.',
            testId: 'toggle-sentinel-todo-external-references-enabled',
        },
    }),
    bool({
        key: 'features.sentinelTodoInlineNotes', default: true, runtime: 'live', runtimeFlag: 'sentinelTodoInlineNotesEnabled',
        ui: {
            tab: 'sentinel', group: 'sentinelTodos', order: 32.595, label: 'Sentinel To-do inline Notes editing', badge: 'experimental',
            hint: 'Click a To-do\'s Notes in its details to edit them in place. Saves only Notes, checks for concurrent changes and grants no execution authority. Enabled by default.',
            testId: 'toggle-sentinel-todo-inline-notes-enabled',
        },
    }),
    bool({
        key: 'features.sentinelTodoScrubber', default: true, runtime: 'live', runtimeFlag: 'sentinelTodoScrubberEnabled',
        ui: {
            tab: 'sentinel', group: 'sentinelTodos', order: 32.6, label: 'Sentinel Coda', badge: 'experimental',
            hint: 'Add the built-in Coda review to the Sentinel To-do tab that checks open items against linked jobs, PRs and commits in a separate read-only chat, on demand or on a schedule. Only evidence-backed Done is applied automatically; other changes are proposals. Enabled by default.',
            testId: 'toggle-sentinel-todo-scrubber-enabled',
        },
    }),
    bool({
        key: 'features.sentinelTodoJobs', default: true, runtime: 'live', runtimeFlag: 'sentinelTodoJobsEnabled',
        ui: {
            tab: 'sentinel', group: 'sentinelTodos', order: 32.61, label: 'Sentinel Refrains', badge: 'experimental',
            dependsOn: 'sentinel.enabled',
            hint: 'Manage refrains (scheduled and on-demand prompts) from each Sentinel chat\'s To-do tab. Requires Sentinel Mode. Enabled by default.',
            testId: 'toggle-sentinel-todo-jobs-enabled',
        },
    }),
    {
        key: 'ralph.finalCheck.maxGapFixLoops',
        value: { kind: 'number', integer: true, min: 1 },
        default: 3,
        runtime: 'live',
    },
    {
        key: 'languageServers.maxSessions',
        value: { kind: 'number', integer: true, min: 1 },
        default: 24,
        runtime: 'live',
    },
    {
        key: 'languageServers.maxSessionsPerWorkspace',
        value: { kind: 'number', integer: true, min: 1 },
        default: 8,
        runtime: 'live',
    },
    bool({
        key: 'dangerousCommandGuard.enabled', default: false, runtime: 'live', runtimeFlag: 'dangerousCommandGuardEnabled',
        ui: {
            tab: 'ai', group: 'aiModes', order: 35, label: 'Dangerous command guard', badge: 'experimental',
            hint: 'In ask mode, screen shell commands against a built-in disallow list (rm -rf /, dd, curl | sh, shutdown) and ask you to approve before they run. Disabled by default.',
            testId: 'toggle-dangerous-command-guard-enabled',
        },
    }),
    bool({
        key: 'vimNavigation.enabled', default: false, runtime: 'live', runtimeFlag: 'vimNavigationEnabled',
        ui: {
            tab: 'appearance', group: 'uiGeneral', order: 40, label: 'Vim-style navigation',
            hint: 'Enable hjkl pane navigation, j/k to step through chats and messages, gg/G to jump, i to focus the input, Esc to blur. Disabled by default.',
            testId: 'toggle-vim-navigation-enabled',
        },
    }),
    bool({
        key: 'cron.enabled', default: true, absentFallback: false, runtime: 'restartRequired', runtimeFlag: 'cronEnabled',
        ui: {
            group: 'infrastructure', order: 10, label: 'Cron & Wakeups', badge: 'restart',
            hint: 'Recurring follow-up crons and one-shot scheduleWakeup tool. Disabled by default — toggling requires a server restart to (de)wire infrastructure.',
            testId: 'toggle-cron-enabled',
        },
    }),
    // `dreams.enabled` is rendered bespoke in the admin Dreams tab
    // (Knowledge nav group), not on the general Settings → Features grid, so it
    // intentionally omits a `ui` block. Runtime flag + PUT validation are unchanged.
    bool({
        key: 'dreams.enabled', default: false, runtime: 'live', runtimeFlag: 'dreamsEnabled',
    }),
    {
        key: 'dreams.provider',
        value: { kind: 'enum', values: ['copilot', 'codex', 'claude', 'opencode'], nullable: true, message: 'dreams.provider must be "copilot", "codex", "claude", or "opencode"' },
        default: undefined,
        runtime: 'live',
    },
    {
        key: 'dreams.model',
        value: { kind: 'string', nullable: true, clearOnEmpty: true },
        default: undefined,
        runtime: 'live',
    },
    {
        key: 'dreams.idleCheckIntervalMs',
        value: { kind: 'number', integer: true, gt: 0, message: 'dreams.idleCheckIntervalMs must be a positive integer number of milliseconds' },
        default: 5 * 60 * 1000,
        runtime: 'restartRequired',
    },
    {
        key: 'dreams.timeoutMs',
        value: { kind: 'number', integer: true, gt: 0, message: 'dreams.timeoutMs must be a positive integer number of milliseconds' },
        default: 3_600_000,
        runtime: 'live',
    },
    bool({
        key: 'excalidraw.enabled', default: false, runtime: 'live', runtimeFlag: 'excalidrawEnabled',
        ui: {
            group: 'review', order: 60, label: 'Excalidraw diagrams',
            hint: 'AI can generate and read Excalidraw diagrams during conversations. Disabled by default.',
            testId: 'toggle-excalidraw-enabled',
        },
    }),
    bool({
        key: 'canvas.enabled', default: true, absentFallback: false, runtime: 'live', runtimeFlag: 'canvasEnabled',
        ui: {
            group: 'review', order: 61, label: 'Canvas panel', badge: 'experimental',
            hint: 'AI can maintain a markdown document in a side panel next to the chat, with live user co-editing. Enabled by default.',
            testId: 'toggle-canvas-enabled',
        },
    }),
    bool({
        key: 'canvasExtensions.enabled', default: false, runtime: 'live',
        ui: {
            group: 'review', order: 61.5, label: 'Copilot canvas extensions', badge: 'experimental',
            hint: 'Allows Node code from opened repos, ~/.copilot/extensions and conversation-generated packages. This grants filesystem and network access; a guest view is not a Node sandbox. Disabled by default.',
            testId: 'toggle-canvas-extensions-enabled',
        },
    }),
    bool({
        key: 'canvasExtensions.singletonPerSession', default: true, runtime: 'live',
        ui: {
            group: 'review', order: 61.6, label: 'One canvas extension instance per chat',
            hint: 'Opening an extension canvas reuses its saved instance in the same chat instead of creating another. Existing extra instances are kept. Enabled by default.',
            dependsOn: 'canvasExtensions.enabled', badge: 'experimental', testId: 'toggle-canvas-extensions-singleton',
        },
    }),
    bool({
        key: 'browserControl.enabled', default: false, runtime: 'live', runtimeFlag: 'browserControlEnabled',
        ui: {
            tab: 'browser', group: 'browserAutomation', order: 10, label: 'Browser control',
            hint: 'Allow AI tools to control the desktop browser. Use /browser to activate browser guidance.',
            badge: 'experimental', testId: 'toggle-browser-control-enabled',
        },
    }),
    bool({
        key: 'browserControl.framesEnabled', default: true, runtime: 'live', runtimeFlag: 'browserFrameControlEnabled',
        ui: {
            tab: 'browser', group: 'browserAutomation', order: 11, label: 'Browser frame control',
            hint: 'Include and target nested browser frames when browser control is enabled.',
            dependsOn: 'browserControl.enabled', badge: 'experimental', testId: 'toggle-browser-frame-control-enabled',
        },
    }),
    bool({
        key: 'browserControl.richPasteEnabled', default: true, runtime: 'live', runtimeFlag: 'browserRichPasteEnabled',
        ui: {
            tab: 'browser', group: 'browserAutomation', order: 12, label: 'Browser rich paste',
            hint: 'Allow bounded HTML and plain-text clipboard paste into an already focused editable selection. Requires frame control. Clipboard contents are not restored.',
            dependsOn: 'browserControl.framesEnabled', badge: 'experimental', testId: 'toggle-browser-rich-paste-enabled',
        },
    }),
    bool({
        key: 'browserControl.backgroundEnabled', default: true, runtime: 'live', runtimeFlag: 'browserBackgroundControlEnabled',
        ui: {
            tab: 'browser', group: 'browserAutomation', order: 13, label: 'Background browser control',
            hint: 'Keep browser control working for a workspace while the desktop window shows another workspace. Actions run on the hidden tab without switching or taking focus.',
            dependsOn: 'browserControl.enabled', badge: 'experimental', testId: 'toggle-browser-background-control-enabled',
        },
    }),
    bool({
        key: 'browserControl.humanTakeoverEnabled', default: false, runtime: 'live', runtimeFlag: 'browserHumanTakeoverEnabled',
        ui: {
            tab: 'browser', group: 'browserAutomation', order: 15, label: 'Browser human takeover',
            hint: 'Pause browser input and observation privately until you explicitly return control. Pending actions require page validation.',
            dependsOn: 'browserControl.enabled', badge: 'experimental', testId: 'toggle-browser-human-takeover-enabled',
        },
    }),
    bool({
        key: 'browserControl.navigationApprovalEnabled', default: true, runtime: 'live', runtimeFlag: 'browserNavigationApprovalEnabled',
        ui: {
            tab: 'browser', group: 'browserAutomation', order: 14, label: 'Ask before new sites',
            hint: 'Ask before AI browser control loads a page from a new root domain (for example google.com). Turn off to allow every site.',
            dependsOn: 'browserControl.enabled', badge: 'experimental', testId: 'toggle-browser-navigation-approval-enabled',
        },
    }),
    bool({
        key: 'browserControl.cursorOverlayEnabled', default: true, runtime: 'live', runtimeFlag: 'browserCursorOverlayEnabled',
        ui: {
            tab: 'browser', group: 'browserAutomation', order: 16, label: 'Show AI cursor',
            hint: 'Draw a cursor and short click, typing, key and scroll effects inside the page while AI controls a browser tab. Hidden from AI screenshots and snapshots.',
            dependsOn: 'browserControl.enabled', badge: 'experimental', testId: 'toggle-browser-cursor-overlay-enabled',
        },
    }),
    bool({
        key: 'browserControl.demoRecordingEnabled', default: false, runtime: 'live', runtimeFlag: 'browserDemoRecordingEnabled',
        ui: {
            tab: 'browser', group: 'browserAutomation', order: 17, label: 'Record browser demos',
            hint: 'Show Record in desktop browser tabs to capture a reviewed, action-only demo for the current chat. Typed values, screenshots and video are never captured; nothing is sent until you choose Send.',
            badge: 'experimental', testId: 'toggle-browser-demo-recording-enabled',
        },
    }),
    bool({
        key: 'browserControl.annotationEnabled', default: true, runtime: 'live', runtimeFlag: 'browserAnnotationEnabled',
        ui: {
            tab: 'browser', group: 'browserAutomation', order: 18, label: 'Browser annotations',
            hint: 'Select page elements or areas and attach screenshot comments to chat messages in desktop browser tabs.',
            testId: 'toggle-browser-annotation-enabled',
        },
    }),
    bool({
        key: 'kusto.enabled', default: false, runtime: 'live', runtimeFlag: 'kustoEnabled',
        ui: {
            tab: 'integrations', group: 'review', order: 62, label: 'Kusto query canvas', badge: 'experimental',
            hint: 'AI and users can run Kusto (KQL) queries against Azure Data Explorer in an interactive canvas with tables and charts. Disabled by default.',
            testId: 'toggle-kusto-enabled',
        },
    }),
    bool({
        key: 'LLMToolSystemOne.enabled', default: true, runtime: 'live', runtimeFlag: 'llmToolSystemOneEnabled',
        ui: {
            group: 'review', order: 64, label: 'System One tool', badge: 'experimental',
            hint: 'Chat AI can call `system_one` for fast yes/no, choice, or score judgments over earlier tool output, files, or short text. Always runs on Copilot (gpt-6-luna), so in Claude, Codex, or OpenCode chats the referenced content is also sent to Copilot. Enabled by default.',
            testId: 'toggle-llm-tool-system-one-enabled',
        },
    }),
    bool({
        key: 'features.toolScripting', default: true, runtime: 'live', runtimeFlag: 'toolScriptingEnabled',
        ui: {
            group: 'review', order: 64.5, label: 'Tool scripting', badge: 'experimental',
            hint: 'Chat AI can call `run_tool_script` to run a short JavaScript script that calls other enabled CoC tools in loops or in parallel, returning only the script result. Approval-gated tools still ask. Enabled by default.',
            testId: 'toggle-tool-scripting-enabled',
        },
    }),
    bool({
        key: 'features.toolScriptingMcp', default: true, runtime: 'live',
        ui: {
            group: 'review', order: 64.55, label: 'MCP in tool scripts', badge: 'experimental',
            dependsOn: 'features.toolScripting',
            hint: 'Allow chat and owner-bound tool scripts to list and call the workspace’s MCP tools, subject to server/tool allowlists and existing approval policy. Requires tool scripting. Enabled by default.',
            testId: 'toggle-tool-scripting-mcp-enabled',
        },
    }),
    bool({
        key: 'features.queryPullRequestTool', default: true, runtime: 'live', runtimeFlag: 'queryPullRequestToolEnabled',
        ui: {
            group: 'review', order: 64.6, label: 'Query pull request tool', badge: 'experimental',
            hint: 'Chat AI can call `query_pull_request` to read GitHub or Azure DevOps pull requests (list with filters, or get by ID) for a repository it names, using this server\'s credentials. Read-only. Enabled by default.',
            testId: 'toggle-query-pull-request-tool-enabled',
        },
    }),
    bool({
        key: 'mcpOauth.enabled', default: false, runtime: 'restartRequired', runtimeFlag: 'mcpOauthEnabled',
        ui: {
            tab: 'integrations', group: 'infrastructure', order: 20, label: 'MCP OAuth', badge: 'restart',
            hint: 'Handle OAuth flows for MCP servers that require authentication. Disabled by default — toggling requires a server restart.',
            testId: 'toggle-mcp-oauth-enabled',
        },
    }),
    bool({
        key: 'mcpOauth.autoRefresh.enabled', default: false, runtime: 'restartRequired',
        ui: {
            tab: 'integrations', group: 'infrastructure', order: 30, label: 'MCP OAuth auto-refresh', badge: 'restart', dependsOn: 'mcpOauth.enabled',
            hint: "Periodically dedup ~/.copilot/mcp-oauth-config/ and refresh AAD-backed tokens before they expire so HTTP MCP servers don't re-prompt for auth. Disabled by default — toggling requires a server restart.",
            testId: 'toggle-mcp-oauth-auto-refresh-enabled',
        },
    }),
    bool({ key: 'containerDefaultAgent.enabled', default: false, runtime: 'live', runtimeFlag: 'containerDefaultAgentEnabled' }),
    bool({ key: 'codex.enabled', default: false, runtime: 'live', runtimeFlag: 'codexEnabled' }),
    bool({ key: 'claude.enabled', default: false, runtime: 'live', runtimeFlag: 'claudeEnabled' }),
    bool({ key: 'opencode.enabled', default: false, runtime: 'live', runtimeFlag: 'opencodeEnabled' }),
    {
        key: 'copilot.transformTransport',
        value: { kind: 'enum', values: ['sdk', 'direct'] },
        default: 'direct',
        runtime: 'restartRequired',
        ui: { tab: 'ai', group: 'aiModes', order: 42, label: 'Copilot one-shot transport',
            hint: 'Used by System One, titles, and other one-shot requests. Direct HTTP uses the Copilot CLI login. Restart the server to apply.',
            badge: 'restart', control: { type: 'select', options: [{ value: 'sdk', label: 'SDK' }, { value: 'direct', label: 'Direct HTTP' }] },
            testId: 'select-copilot-transform-transport' },
    },
    {
        key: 'defaultProvider',
        value: { kind: 'enum', values: ['copilot', 'codex', 'claude', 'opencode'], message: 'defaultProvider must be "copilot", "codex", "claude", or "opencode"' },
        default: 'copilot',
        runtime: 'restartRequired',
        runtimeFlag: 'defaultProvider',
    },
    {
        key: 'agentProviderRouting.auto',
        value: { kind: 'custom', validate: validateAutoProviderRouting },
        default: DEFAULT_AUTO_PROVIDER_ROUTING,
        runtime: 'restartRequired',
        customMerge: true,
    },

    bool({
        key: 'features.focusedDiff', default: false, runtime: 'live', runtimeFlag: 'focusedDiffEnabled',
        ui: {
            group: 'review', order: 10, label: 'Focused Diff',
            hint: 'AI-powered hunk classification for PR diffs. Highlights logic changes and dims mechanical edits.',
            testId: 'toggle-focused-diff-enabled',
        },
    }),
    bool({
        key: 'features.gitCrossCloneCherryPick', default: true, absentFallback: false, runtime: 'live', runtimeFlag: 'gitCrossCloneCherryPickEnabled',
        ui: {
            group: 'review', order: 20, label: 'Cross-clone cherry-pick', badge: 'experimental',
            hint: 'Adds a Git commit context-menu action that transfers one commit to another registered clone using patch export/apply. Enabled by default.',
            testId: 'toggle-git-cross-clone-cherry-pick-enabled',
        },
    }),
    bool({
        key: 'features.diffFilePicker', default: true, runtime: 'live', runtimeFlag: 'diffFilePickerEnabled',
        ui: {
            tab: 'appearance', group: 'editorFiles', order: 50, label: 'Diff header file picker',
            hint: 'Click the file path in a multi-file diff header to search and jump to another changed file. Enabled by default.',
            testId: 'toggle-diff-file-picker-enabled',
        },
    }),
    bool({
        key: 'features.diffContentSearch', default: false, runtime: 'live', runtimeFlag: 'diffContentSearchEnabled',
        ui: {
            tab: 'appearance', group: 'editorFiles', order: 55, label: 'Diff content search',
            hint: 'Search the old and new contents of changed files in commit, branch, pull request and working changes reviews.',
            testId: 'toggle-diff-content-search-enabled',
        },
    }),
    bool({
        key: 'features.diffEngineToggle', default: false, runtime: 'live', runtimeFlag: 'diffEngineToggleEnabled',
        ui: {
            tab: 'appearance', group: 'editorFiles', order: 57, label: 'Diff engine toggle',
            hint: 'Show the Classic/Editor switch in file diff toolbars. When off, diffs use the Editor and switch to Classic only for content the Editor cannot show.',
            testId: 'toggle-diff-engine-toggle-enabled',
        },
    }),
    bool({
        key: 'features.sessionContextAttachments', default: true, absentFallback: false, runtime: 'live', runtimeFlag: 'sessionContextAttachmentsEnabled',
        ui: {
            tab: 'chat', group: 'review', order: 30, label: 'Session context attachments', badge: 'experimental',
            hint: 'Allow dragging existing same-workspace chat sessions into chat composers as pointer-only context. Enabled by default.',
            testId: 'toggle-session-context-attachments-enabled',
        },
    }),
    bool({
        key: 'features.chatPad', default: false, runtime: 'live', runtimeFlag: 'chatPadEnabled',
        ui: {
            tab: 'chat', group: 'review', order: 35, label: 'Chat Pad', badge: 'experimental',
            hint: 'A sticky note at the top-right of each chat where the AI saves key facts (IDs, accounts, times) with the pad_set tool. You can copy, edit, add and delete rows. Disabled by default.',
            testId: 'toggle-chat-pad-enabled',
        },
    }),
    bool({
        key: 'features.commitChatLens', default: true, absentFallback: false, runtime: 'live', runtimeFlag: 'commitChatLensEnabled',
        ui: {
            tab: 'appearance', group: 'uiChat', order: 50, label: 'Review chat lens', badge: 'experimental',
            hint: 'Open unpinned commit and pull-request review chat as a desktop bottom-right lens instead of the side panel or drawer. Enabled by default.',
            testId: 'toggle-commit-chat-lens-enabled',
        },
    }),
    {
        key: 'features.commitChatLensDormantMode',
        value: { kind: 'enum', values: ['ghost', 'pill', 'ghost-then-pill'], message: "features.commitChatLensDormantMode must be 'ghost', 'pill', or 'ghost-then-pill'" },
        default: 'ghost',
        runtime: 'live',
        runtimeFlag: 'commitChatLensDormantMode',
        ui: {
            tab: 'appearance', group: 'uiChat', order: 51, label: 'Lens dormant mode', dependsOn: 'features.commitChatLens',
            hint: 'How the lens recedes when your cursor leaves it. Ghost fades to near-transparent; Pill collapses to a compact status pill; Ghost fade, then pill fades first and auto-collapses to the pill after 15s of inactivity.',
            control: {
                type: 'select',
                options: [
                    { value: 'ghost', label: 'Ghost fade' },
                    { value: 'pill', label: 'Collapse to pill' },
                    { value: 'ghost-then-pill', label: 'Ghost fade, then pill' },
                ],
            },
            testId: 'select-commit-chat-lens-dormant-mode',
        },
    },
    bool({ key: 'features.autoAgentProviderRouting', default: false, runtime: 'restartRequired', runtimeFlag: 'autoAgentProviderRoutingEnabled' }),
    bool({
        key: 'features.nativeCliSessions', default: false, runtime: 'live', runtimeFlag: 'nativeCliSessionsEnabled',
        ui: {
            group: 'dashboard', order: 60, label: 'Native CLI sessions', badge: 'experimental',
            hint: 'Read-only CLI Sessions tab that lists native Copilot, Codex, and Claude Code sessions for the active workspace. Disabled by default.',
            testId: 'toggle-native-cli-sessions-enabled',
        },
    }),
    bool({
        key: 'features.teamsBridgeObservability', default: false, runtime: 'live', runtimeFlag: 'teamsBridgeObservabilityEnabled',
        ui: {
            tab: 'teams', group: 'teamsBridge', order: 61, label: 'Teams bridge observability', badge: 'experimental',
            hint: 'Collect safe, bounded history for normal CoC Teams channel connections. Disabled by default.',
            testId: 'toggle-teams-bridge-observability-enabled',
        },
    }),
    bool({
        key: 'features.teamsAiAnswerRelay', default: true, runtime: 'live', runtimeFlag: 'teamsAiAnswerRelayEnabled',
        ui: {
            tab: 'teams', group: 'teamsBridge', order: 61.5, label: 'Teams AI answer relay', badge: 'experimental',
            hint: 'Enabled by default for a connected bridge. Reply with completed Ask answers or safe terminal notices in their originating Teams threads for new requests. Turn off to stop answer relay and thread reply polling immediately; no restart or reconnect required.',
            testId: 'toggle-teams-ai-answer-relay-enabled',
        },
    }),
    bool({
        key: 'features.teamsMessageReaction', default: false, runtime: 'live', runtimeFlag: 'teamsMessageReactionEnabled',
        ui: {
            tab: 'teams', group: 'teamsBridge', order: 61.75, label: 'Teams message reaction', badge: 'experimental',
            hint: 'Attempt a Like reaction on new channel messages before processing; ordinary replies remain unchanged. Disabled by default.',
            testId: 'toggle-teams-message-reaction-enabled',
        },
    }),
    bool({
        key: 'features.teamsOutboundCompliance', default: false, runtime: 'live',
        ui: {
            tab: 'teams', group: 'teamsOutboundCompliance', order: 10, label: 'Outbound compliance check',
            hint: 'Require one Copilot compliance decision before each outbound text message from native @coc mentions and Robot reactions. Applies live to all workspaces on this server. Disabled by default.',
            testId: 'toggle-teams-outbound-compliance-enabled',
        },
    }),
    {
        key: 'teamsOutboundCompliance.prompt', value: { kind: 'string' }, default: '', runtime: 'live',
        ui: {
            tab: 'teams', group: 'teamsOutboundCompliance', order: 20, label: 'Compliance decision prompt', dependsOn: 'features.teamsOutboundCompliance',
            hint: 'Define when outbound text is allowed or blocked. Required when the check is enabled. The decision includes the complete formatted message and its source trigger, not unrelated chat history. Policy rejection or a decision API error sends no Teams text; the failure is reported in CoC on the Teams status card.',
            control: { type: 'textarea' }, testId: 'textarea-teams-outbound-compliance-prompt',
        },
    },
    {
        key: 'teamsRouting.workspaceId',
        value: {
            kind: 'custom',
            validate: value => typeof value === 'string' && value.length <= 256 && /^[a-zA-Z0-9_-]*$/.test(value)
                ? undefined : 'Select a local workspace ID registered on this server.',
        },
        default: '', runtime: 'live',
        ui: {
            tab: 'teams', group: 'teamsBridge', order: 2, label: 'Mention and reaction workspace',
            hint: 'Teams mentions and reactions use this workspace on the configured server.',
            control: { type: 'workspace', includeRepoGroups: true }, testId: 'select-teams-routing-workspace',
        },
    },
    bool({
        key: 'features.teamsIc3OwnCommands', default: false, runtime: 'live',
        ui: {
            tab: 'teams', group: 'teamsOwnCommands', order: 10, label: 'Enable IC3 @coc own commands', badge: 'experimental',
            hint: 'Teams @coc <prompt> messages share one Ask conversation per Teams chat in the shared mention and reaction workspace and return each answer through IC3. Requires the IC3 region saved in the Teams connection card. Trouter notifications trigger chat reads, with background fallback scans and native Azure CLI authentication. Interactive questions stay in the dashboard.',
            testId: 'toggle-teams-ic3-own-commands-enabled',
        },
    }),
    {
        key: 'teamsIc3OwnCommands.workspaceId',
        value: {
            kind: 'custom',
            validate: value => typeof value === 'string' && value.length <= 256 && /^[a-zA-Z0-9_-]*$/.test(value)
                ? undefined : 'Select a local workspace ID registered on this server.',
        },
        default: '', runtime: 'live',
        ui: {
            tab: 'teams', group: 'teamsOwnCommands', order: 20, label: 'Command workspace', dependsOn: 'features.teamsIc3OwnCommands',
            hint: 'Required. Teams commands run in this registered local workspace or repo group on the configured machine, not the dashboard selection.',
            control: { type: 'workspace', includeRepoGroups: true }, testId: 'select-teams-ic3-command-workspace',
        },
    },
    bool({
        key: 'features.teamsReactionDelegation', default: false, runtime: 'live',
        ui: {
            tab: 'teams', group: 'teamsReactionDelegation', order: 10, label: 'Enable Robot reaction delegation', badge: 'experimental',
            hint: 'Start separate Ask jobs for your live Robot reactions in Teams self, direct and group chats in the shared mention and reaction workspace. The dispatcher skill defines permissions, checks and procedure; questions stay in the dashboard. Dispatcher-reported done adds Checkmark; rejected adds Crossmark. Existing approval for the current revision counts as done without another vote. Missing evidence or incomplete work is rejected.',
            testId: 'toggle-teams-reaction-delegation-enabled',
        },
    }),
    {
        key: 'teamsReactionDelegation.workspaceId',
        value: {
            kind: 'custom',
            validate: value => typeof value === 'string' && value.length <= 256 && /^[a-zA-Z0-9_-]*$/.test(value)
                ? undefined : 'Select a local workspace ID registered on this server.',
        },
        default: '', runtime: 'live',
        ui: {
            tab: 'teams', group: 'teamsReactionDelegation', order: 20, label: 'Execution workspace', dependsOn: 'features.teamsReactionDelegation',
            hint: 'Required when enabled. Teams reaction jobs run in this registered local workspace or repo group on the configured machine, with its normal provider and model defaults.',
            control: { type: 'workspace', includeRepoGroups: true }, testId: 'select-teams-reaction-workspace',
        },
    },
    {
        key: 'teamsReactionDelegation.dispatcherSkill',
        value: {
            kind: 'custom',
            validate: value => typeof value === 'string' && value.length <= 256
                && (value === '' || /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value))
                ? undefined : 'Select one dispatcher skill by name, not a file path.',
        },
        default: '', runtime: 'live',
        ui: {
            tab: 'teams', group: 'teamsReactionDelegation', order: 30, label: 'Dispatcher skill', dependsOn: 'features.teamsReactionDelegation',
            hint: 'Select one enabled skill from the execution workspace to handle Teams reactions. Its instructions define task interpretation, specialists, permissions and procedure. This is prompt policy, not an authorization boundary.',
            control: { type: 'skill', workspaceKey: 'teamsRouting.workspaceId' },
            testId: 'select-teams-reaction-dispatcher-skill',
        },
    },
    bool({
        key: 'features.sentinelDesktopMirror', default: false, runtime: 'live', runtimeFlag: 'sentinelDesktopMirrorEnabled',
        ui: {
            tab: 'sentinel', group: 'sentinelMessaging', order: 61.8, label: 'Sentinel desktop messaging mirror', badge: 'experimental',
            hint: 'Mirror newly accepted dashboard messages and final answers to their active local Sentinel messaging binding. WhatsApp uploads allow up to 10 files and 10 MiB total; invalid or oversized uploads reject submission. Delivery failures appear in the chat; uncertain sends require manual reconciliation. Existing history is not replayed.',
            testId: 'toggle-sentinel-desktop-mirror-enabled',
        },
    }),
    bool({
        key: 'features.botManagedConversations', default: false, runtime: 'live', runtimeFlag: 'botManagedConversationsEnabled',
        ui: {
            tab: 'integrations', group: 'dashboard', order: 61.9, label: 'Bot-managed conversations', badge: 'experimental',
            hint: 'Identify conversations controlled by the Teams or WhatsApp bridge, independently of their AI provider. Disabled by default.',
            testId: 'toggle-bot-managed-conversations-enabled',
        },
    }),
    bool({
        key: 'features.quickAskSidenotes', default: true, absentFallback: false, runtime: 'live', runtimeFlag: 'quickAskSidenotesEnabled',
        ui: {
            tab: 'chat', group: 'dashboard', order: 62, label: 'Quick Ask side-notes', badge: 'experimental',
            hint: 'Select text in an assistant chat message to run a cheap one-shot AI lookup, attached as a clickable side-note bubble (never posted into the main thread). Enabled by default.',
            testId: 'toggle-quick-ask-sidenotes-enabled',
        },
    }),
    bool({
        key: 'features.arxivPaperIngest', default: false, runtime: 'live', runtimeFlag: 'arxivPaperIngestEnabled',
        ui: {
            tab: 'editors', group: 'editorNotes', order: 10, label: 'Automatic arXiv PDF ingest', badge: 'experimental',
            hint: 'Pasting a lone arXiv link in the Notes editor downloads a local PDF copy and embeds it in the note. Disabled by default.',
            testId: 'toggle-arxiv-paper-ingest-enabled',
        },
    }),
    bool({
        key: 'features.scopeSwitcher', default: true, absentFallback: false, runtime: 'live', runtimeFlag: 'scopeSwitcherEnabled',
        ui: {
            tab: 'appearance', group: 'uiGeneral', order: 66, label: 'Scope slide switcher', badge: 'experimental',
            hint: 'Replace the My Work / My Life toggles and the workspace identity chip with one sliding segmented switcher in the remote-first desktop header. Enabled by default.',
            testId: 'toggle-scope-switcher-enabled',
        },
    }),
    bool({
        key: 'features.pinnedScopes', default: true, absentFallback: false, runtime: 'live', runtimeFlag: 'pinnedScopesEnabled',
        ui: {
            tab: 'appearance', group: 'uiGeneral', order: 66.5, label: 'Pinned scope segments', badge: 'experimental',
            hint: 'Pin repos and repo groups from the workspace picker so they get their own persistent segments in the scope slide switcher, between My Work / My Life and the workspace chip. Requires the scope slide switcher. Enabled by default.',
            testId: 'toggle-pinned-scopes-enabled',
        },
    }),
    bool({
        key: 'features.repoGroupExclusiveWriter', default: false, runtime: 'live', runtimeFlag: 'repoGroupExclusiveWriterEnabled',
        ui: {
            group: 'dashboard', order: 67, label: 'Exclusive repo-group writer', badge: 'experimental',
            hint: 'Shared repos default to read-only in additional groups. Revoke the existing group writer before granting another. Existing conflicts remain unchanged.',
            testId: 'toggle-repo-group-exclusive-writer-enabled',
        },
    }),
    bool({
        key: 'features.repoGroupAggregatedChats', default: false, runtime: 'live', runtimeFlag: 'repoGroupAggregatedChatsEnabled',
        ui: {
            tab: 'appearance', group: 'uiChat', order: 30, label: 'Repo-group aggregated chats', badge: 'experimental',
            hint: "A repo group's Workspace chat list also shows every chat in its member repos, with a muted repo prefix. Chats keep their own repo, queue and server; nothing is moved. Disabled by default.",
            testId: 'toggle-repo-group-aggregated-chats-enabled',
        },
    }),
    bool({
        key: 'features.schedulesInScheduledSlide', default: true, runtime: 'live', runtimeFlag: 'schedulesInScheduledSlideEnabled',
        ui: {
            tab: 'appearance', group: 'uiGeneral', order: 68, label: 'Schedules in Scheduled slide', badge: 'experimental',
            hint: 'Moves schedule management (create/edit/run/pause/delete + run history) into the chat-list "Scheduled" slide, opening create and detail in the main pane and hiding the old Schedules tab. Enabled by default.',
            testId: 'toggle-schedules-in-scheduled-slide-enabled',
        },
    }),
    bool({
        key: 'features.chatFolders', default: false, runtime: 'live', runtimeFlag: 'chatFoldersEnabled',
        ui: {
            tab: 'appearance', group: 'uiChat', order: 20, label: 'Chat folders', badge: 'experimental',
            hint: 'Adds user-created folders to the chat list: name and color a folder, file chats and task rows into it by drag or context menu, and collapse it away. Filing is manual and reversible; nothing is auto-filed. Disabled by default.',
            testId: 'toggle-chat-folders-enabled',
        },
    }),
    bool({
        key: 'features.railManualRefresh', default: true, runtime: 'live', runtimeFlag: 'railManualRefreshEnabled',
        ui: {
            tab: 'appearance', group: 'uiGeneral', order: 76, label: 'Refresh on collapsed sidebar', badge: 'experimental',
            hint: 'Adds a manual refresh button for sidebar chats and running, queued and pinned jobs. Enabled by default.',
            testId: 'toggle-rail-manual-refresh-enabled',
        },
    }),
    bool({
        key: 'features.adminMachineSwitch', default: true, runtime: 'live', runtimeFlag: 'adminMachineSwitchEnabled',
        ui: {
            group: 'dashboard', order: 68, label: 'Configure another machine from Admin', badge: 'experimental',
            hint: 'Adds a "Configure machine" selector to the CoC Desktop Admin dialog, so server-owned Admin pages can target a registered remote server. Workspaces, chats and the desktop connection are unchanged. Enabled by default.',
            testId: 'toggle-admin-machine-switch-enabled',
        },
    }),
    bool({
        key: 'features.schedulerDelayHint', default: true, runtime: 'live', runtimeFlag: 'schedulerDelayHintEnabled',
        ui: {
            tab: 'appearance', group: 'uiGeneral', order: 75, label: 'Scheduler delay hint', badge: 'experimental',
            hint: 'Shows the configured delay between tasks on the ALL and AP scheduler buttons for each scope. Enabled by default.',
            testId: 'toggle-scheduler-delay-hint-enabled',
        },
    }),
    bool({
        key: 'features.railStatusActions', default: true, runtime: 'live', runtimeFlag: 'railStatusActionsEnabled',
        ui: {
            tab: 'appearance', group: 'uiGeneral', order: 74, label: 'Admin and quota on collapsed sidebar', badge: 'experimental',
            hint: 'Also shows the Admin gear and the provider quota ring at the bottom of the collapsed workspace sidebar, reusing the status bar\'s actions and quota data. Enabled by default.',
            testId: 'toggle-rail-status-actions-enabled',
        },
    }),
    bool({
        key: 'features.ralphMultiAgentGrill', default: false, runtime: 'live', runtimeFlag: 'ralphMultiAgentGrillEnabled',
        ui: {
            tab: 'ai', group: 'aiModes', order: 15, label: 'Ralph Multi-Agent Grilling', badge: 'experimental',
            hint: 'Adds the question planning setup card, separate grill-agent calls, dedupe, provenance, and grouped consolidated questions to Ralph grilling. Disabled by default.',
            testId: 'toggle-ralph-multi-agent-grill-enabled',
        },
    }),

    bool({
        key: 'workItems.hierarchy.enabled', default: true, absentFallback: false, runtime: 'live', runtimeFlag: 'workItemsHierarchyEnabled',
        ui: {
            group: 'workItems', order: 10, label: 'Work Items Hierarchy Board',
            hint: 'Extends the Work Items tab into an Epic → Feature → PBI → Work Item / Bug hierarchy board. Enabled by default.',
            testId: 'toggle-work-items-hierarchy-enabled',
        },
    }),
    bool({
        key: 'workItems.sync.enabled', default: false, runtime: 'live', runtimeFlag: 'workItemsSyncEnabled',
        ui: {
            tab: 'integrations', group: 'workItems', order: 20, label: 'Remote Work Items', badge: 'preview',
            hint: 'Enables remote provider integration for hierarchy mode: provider status, imports, save-to-provider updates, and background polling. Requires the hierarchy board and never stores provider tokens.',
            testId: 'toggle-work-items-sync-enabled',
        },
    }),
    bool({
        key: 'workItems.aiAuthoring.enabled', default: false, runtime: 'live', runtimeFlag: 'workItemsAiAuthoringEnabled',
        ui: {
            group: 'workItems', order: 30, label: 'Work Items AI Authoring', badge: 'experimental',
            hint: 'Adds AI-assisted work item creation and improvement to the Work Items tab. Disabled by default.',
            testId: 'toggle-work-items-ai-authoring-enabled',
        },
    }),
    bool({
        key: 'workItems.workflow.enabled', default: false, runtime: 'live', runtimeFlag: 'workItemsWorkflowEnabled',
        ui: {
            group: 'workItems', order: 40, label: 'Work Items Workflow', badge: 'experimental',
            hint: 'Enables the durable Work Items/Goals command-center workflow. Disabled by default.',
            testId: 'toggle-work-items-workflow-enabled',
        },
    }),

    bool({
        key: 'effortLevels.enabled', default: true, runtime: 'live', runtimeFlag: 'effortLevelsEnabled',
        ui: {
            tab: 'ai', group: 'aiModes', order: 40, label: 'Effort Tiers', badge: 'experimental',
            hint: 'Use a single Very Low / Low / Medium / High effort selector in chat composers instead of separate model and reasoning-effort controls. Configure tier mappings per provider on the AI Provider page; turn this off to use the legacy controls.',
            testId: 'toggle-effort-levels-enabled',
        },
    }),

    bool({
        key: 'features.chatStyleSelector', default: true, absentFallback: false, runtime: 'live', runtimeFlag: 'chatStyleSelectorEnabled',
        ui: {
            tab: 'chat', group: 'aiModes', order: 45, label: 'Chat style selector', badge: 'experimental',
            hint: 'Adds a Style chip (Human / Direct / Terse / Structured) beside Effort in chat composers. Style changes how the response is written — not the model, effort, tools, or permissions. Enabled by default.',
            testId: 'toggle-chat-style-selector-enabled',
        },
    }),
    bool({
        key: 'features.composerWordHint', default: true, runtime: 'live', runtimeFlag: 'composerWordHintEnabled',
        ui: {
            tab: 'appearance', group: 'uiChat', order: 10, label: 'Composer word hint',
            hint: 'Shows a gray inline hint that finishes the English word you are typing in chat composers when only one or two common words match. Runs in the browser; Tab accepts, Esc dismisses. Enabled by default.',
            testId: 'toggle-composer-word-hint-enabled',
        },
    }),
    bool({
        key: 'features.chatProviderSwitching', default: false, runtime: 'live', runtimeFlag: 'chatProviderSwitchingEnabled',
        ui: {
            tab: 'chat', group: 'aiModes', order: 46, label: 'Follow-up provider switching', badge: 'experimental',
            hint: 'Allow idle Ask and Autopilot conversations to continue with a different concrete AI provider. Disabled by default.',
            testId: 'toggle-chat-provider-switching-enabled',
        },
    }),
    bool({
        key: 'features.chatHistoryPaging', default: true, runtime: 'live', runtimeFlag: 'chatHistoryPagingEnabled',
        ui: {
            tab: 'chat', group: 'aiModes', order: 47, label: 'Chat history paging', badge: 'experimental',
            hint: 'Open chats on the latest turns and load earlier messages automatically when scrolling up. Enabled by default.',
            testId: 'toggle-chat-history-paging-enabled',
        },
    }),
    bool({
        key: 'features.sentinelResultCards', default: true, runtime: 'live', runtimeFlag: 'sentinelResultCardsEnabled',
        ui: {
            tab: 'appearance', group: 'uiChat', order: 40, label: 'Sentinel result cards', badge: 'experimental',
            hint: 'Show delegated job results as collapsed cards. Presentation only; results still require assessment and grant no new authorization. Enabled by default.',
            testId: 'toggle-sentinel-result-cards-enabled',
        },
    }),

    // Deliberately has no `ui` block: the control lives on the Chat Style card
    // in the Chat settings tab (`#admin/settings/chat`), not on the
    // Features card. Validation, the default, and the `defaultChatStyle`
    // runtime flag are still driven from here.
    {
        key: 'features.defaultChatStyle',
        value: { kind: 'enum', values: CHAT_STYLES, message: `features.defaultChatStyle must be one of ${CHAT_STYLES.join(', ')}` },
        default: 'default',
        runtime: 'live',
        runtimeFlag: 'defaultChatStyle',
    },

    // Per-style prompt text, edited on the Chat Style settings section. No
    // `ui` (multiline text has no registry control shape) and no `runtimeFlag`:
    // the text is only ever read server-side when a style is injected, and the
    // admin card hydrates from the resolved config it already fetches.
    {
        key: 'features.chatStylePrompts',
        value: { kind: 'custom', validate: validateChatStylePromptOverrides },
        default: {},
        runtime: 'live',
        normalize: normalizeChatStylePromptOverrides,
    },

    bool({
        key: 'features.gitWorktreeExecution', default: false, runtime: 'live', runtimeFlag: 'gitWorktreeExecutionEnabled',
        ui: {
            tab: 'ai', group: 'aiModes', order: 50, label: 'Git Worktree Execution', badge: 'experimental',
            hint: 'Adds an opt-in "Use isolated Git worktree" option to Work Item and Ralph launches so autonomous coding runs in a per-run worktree while the workspace checkout stays untouched. Disabled by default.',
            testId: 'toggle-git-worktree-execution-enabled',
        },
    }),

    // One flag covers BOTH async capabilities and host.complete: the LLM call
    // only exists inside an async capability, so a server with async off has no
    // way to reach it and a second flag would have no reachable state of its
    // own. Split them if a use for async-without-the-model ever appears.
    bool({
        key: 'features.explorerEditorTabs', default: true, runtime: 'live', runtimeFlag: 'explorerEditorTabsEnabled',
        ui: {
            tab: 'appearance', group: 'editorFiles', order: 10, label: 'Explorer editor tabs', badge: 'experimental',
            hint: 'VS Code-style multiple editor tabs in the File Explorer: a preview tab that single-clicks replace, pinned tabs from double-click or editing, drag reorder, MRU cycling, and per-workspace restore. Enabled by default — with the flag off the Explorer keeps its single preview pane.',
            testId: 'toggle-explorer-editor-tabs-enabled',
        },
    }),
    bool({
        key: 'features.explorerDelete', default: true, runtime: 'live', runtimeFlag: 'explorerDeleteEnabled',
        ui: {
            tab: 'appearance', group: 'editorFiles', order: 60, label: 'Explorer deletion', badge: 'experimental',
            hint: 'Allow confirmed permanent file and folder deletion in the owning workspace. Enabled by default.',
            testId: 'toggle-explorer-delete-enabled',
        },
    }),
    bool({
        key: 'features.mcpServer', default: false, runtime: 'live',
        ui: {
            tab: 'integrations', group: 'infrastructure', order: 40, label: 'Local MCP server',
            hint: 'Serve CoC chat tools to local MCP clients over Streamable HTTP at /mcp on this server\'s port. Loopback clients only.',
            testId: 'toggle-mcp-server-enabled',
        },
    }),
    bool({
        key: 'features.markdownPanelPreview', default: true, runtime: 'live', runtimeFlag: 'markdownPanelPreviewEnabled',
        ui: {
            tab: 'appearance', group: 'editorFiles', order: 20, label: 'Markdown panel preview', badge: 'experimental',
            hint: 'Open Markdown file tabs in the unified right panel as rendered Markdown, with a switch to the raw editor. Enabled by default.',
            testId: 'toggle-markdown-panel-preview-enabled',
        },
    }),
    bool({
        key: 'features.panelSourceSplit', default: true, runtime: 'live', runtimeFlag: 'panelSourceSplitEnabled',
        ui: {
            tab: 'appearance', group: 'editorFiles', order: 30, label: 'Side-by-side source files', badge: 'experimental',
            hint: 'Drag a file tab to the right edge of the unified right panel, or use its tab menu, to view and edit two source files side by side. The split lasts for the current session. Enabled by default.',
            testId: 'toggle-panel-source-split-enabled',
        },
    }),
    bool({
        key: 'features.panelTabReordering', default: true, runtime: 'live', runtimeFlag: 'panelTabReorderingEnabled',
        ui: {
            tab: 'appearance', group: 'editorFiles', order: 40, label: 'Panel tab reordering', badge: 'experimental',
            hint: 'Reorder mixed resource tabs by dragging, Alt+Left/Right, or the tab menu. Saves order per workspace and chat without moving content between owners. Enabled by default.',
            testId: 'toggle-panel-tab-reordering-enabled',
        },
    }),
    bool({
        key: 'features.panelTabGroups', default: true, runtime: 'live', runtimeFlag: 'panelTabGroupsEnabled',
        ui: {
            tab: 'appearance', group: 'editorFiles', order: 45, label: 'Panel tab groups', badge: 'experimental',
            hint: 'Group right-panel tabs into Tools, Files, Web, and Canvas, with three visible tabs per group and searchable overflow. Enabled by default.',
            testId: 'toggle-panel-tab-groups-enabled',
        },
    }),
    bool({
        key: 'features.binaryFileReveal', default: true, runtime: 'live', runtimeFlag: 'binaryFileRevealEnabled',
        ui: {
            tab: 'appearance', group: 'editorFiles', order: 47, label: 'Open binary files in Explorer', badge: 'experimental',
            hint: 'Adds an "Open in Explorer" button to a right-panel file tab that cannot preview a binary file. It shows the file in the owning server\'s system file manager and never opens the file. Enabled by default.',
            testId: 'toggle-binary-file-reveal-enabled',
        },
    }),
    bool({
        key: 'features.fileHistory', default: false, runtime: 'live', runtimeFlag: 'fileHistoryEnabled',
        ui: {
            tab: 'appearance', group: 'editorFiles', order: 48, label: 'File history', badge: 'experimental',
            hint: 'Adds a History button to right-panel file tabs. It lists the commits on the current branch that changed the file, following renames, and shows each commit\'s diff for that file. Read-only. Disabled by default.',
            testId: 'toggle-file-history-enabled',
        },
    }),
    bool({
        key: 'features.fileBlame', default: false, runtime: 'live', runtimeFlag: 'fileBlameEnabled',
        ui: {
            tab: 'appearance', group: 'editorFiles', order: 49, label: 'File blame', badge: 'experimental',
            hint: 'Adds a Blame button to right-panel file tabs. It shows who last changed each line on the current branch; hover for the full commit and click to open it. Unsaved or changed lines show "Not committed yet". Read-only. Disabled by default.',
            testId: 'toggle-file-blame-enabled',
        },
    }),
    bool({
        key: 'features.htmlPageTab', default: true, runtime: 'live', runtimeFlag: 'htmlPageTabEnabled',
        ui: {
            tab: 'browser', group: 'browserPages', order: 10, label: 'HTML page tabs',
            hint: 'Desktop app only: clicking a local .html/.htm link in a chat response opens the rendered page in a right-panel tab. When off, the link opens in the source viewer.',
            testId: 'toggle-html-page-tab-enabled',
        },
    }),
    bool({
        key: 'features.browserTabShortcuts', default: true, runtime: 'live', runtimeFlag: 'browserTabShortcutsEnabled',
        ui: {
            tab: 'browser', group: 'browserPages', order: 20, label: 'Browser tab shortcuts', badge: 'experimental',
            hint: 'Ctrl+1–8 (Cmd on macOS) switch to that right-panel browser tab and Ctrl+9 to the last one. Hold the key to show each tab\'s shortcut.',
            testId: 'toggle-browser-tab-shortcuts-enabled',
        },
    }),
    bool({
        key: 'features.chatScopedBrowserTabs', default: false, runtime: 'live', runtimeFlag: 'chatScopedBrowserTabsEnabled',
        ui: {
            tab: 'browser', group: 'browserPages', order: 30, label: 'Conversation browser tabs', badge: 'experimental',
            hint: 'Web pages opened in a conversation show in the right panel only while that conversation is selected. Switching away hides them without closing them; pages opened with no conversation selected stay visible everywhere. Disabled by default.',
            testId: 'toggle-chat-scoped-browser-tabs-enabled',
        },
    }),
    bool({
        key: 'features.browserFavorites', default: false, runtime: 'live', runtimeFlag: 'browserFavoritesEnabled',
        ui: {
            tab: 'browser', group: 'browserPages', order: 40, label: 'Browser favorites', badge: 'experimental',
            hint: 'Adds a star button to the desktop browser toolbar. It saves favorite pages for every workspace and lists your 10 most-visited sites from browser history. Clearing history clears most-visited sites but keeps favorites. Disabled by default.',
            testId: 'toggle-browser-favorites-enabled',
        },
    }),
    {
        key: 'features.browserSearchEngine',
        value: { kind: 'enum', values: ['off', 'google', 'bing', 'duckduckgo'], message: "features.browserSearchEngine must be 'off', 'google', 'bing', or 'duckduckgo'" },
        default: 'off',
        runtime: 'live',
        runtimeFlag: 'browserSearchEngine',
        ui: {
            tab: 'browser', group: 'browserPages', order: 50, label: 'Address bar search',
            hint: 'Text typed in the browser address bar that is not a web address opens a search with this engine. Off shows an error instead. Links from chats and restored tabs never become searches. Off by default.',
            control: {
                type: 'select',
                options: [
                    { value: 'off', label: 'Off' },
                    { value: 'google', label: 'Google' },
                    { value: 'bing', label: 'Bing' },
                    { value: 'duckduckgo', label: 'DuckDuckGo' },
                ],
            },
            testId: 'select-browser-search-engine',
        },
    },

    bool({
        key: 'features.sensitiveInput', default: false, runtime: 'live',
        ui: {
            tab: 'browser', group: 'browserAutomation', order: 20, label: 'Sensitive input for ask_user', badge: 'experimental',
            hint: 'Lets the AI ask for a secret (browser login cookies) with an ask_user sensitive-input question. You paste it in the CoC desktop dashboard and it goes straight to the desktop browser; the AI and server only get a count. Disabled by default.',
            testId: 'toggle-sensitive-input-enabled',
        },
    }),
];

// ── derived views ─────────────────────────────────────────────────────────────

/** All flat keys, in registry order. */
export const ADMIN_SETTING_KEYS: readonly string[] = ADMIN_SETTING_DEFINITIONS.map(d => d.key);

/** Dot-notation (namespaced) keys — tracked by the namespace registry. */
export const NAMESPACED_ADMIN_SETTING_KEYS: readonly string[] =
    ADMIN_SETTING_KEYS.filter(key => key.includes('.'));

/** Flat (non-namespaced) admin keys — top-level scalars merged by the kernel. */
export const TOP_LEVEL_ADMIN_SETTING_KEYS: readonly string[] =
    ADMIN_SETTING_KEYS.filter(key => !key.includes('.'));

/** Look up a definition by flat key. */
export function getAdminSettingDefinition(key: string): AdminSettingDefinition | undefined {
    return ADMIN_SETTING_DEFINITIONS.find(d => d.key === key);
}

/** Settings tab a `ui` definition is placed on (`'features'` when unset). */
export function getFeatureSettingTab(def: AdminSettingDefinition): FeatureSettingTab {
    return def.ui?.tab ?? 'features';
}

/**
 * Settings surfaced in a registry-driven feature section, sorted by group
 * order. Pass `tab` to keep only the rows placed on that settings tab.
 */
export function getFeatureCardSettings(group: FeatureGroupId, tab?: FeatureSettingTab): readonly AdminSettingDefinition[] {
    return ADMIN_SETTING_DEFINITIONS
        .filter(d => d.ui?.group === group && (tab === undefined || getFeatureSettingTab(d) === tab))
        .sort((a, b) => (a.ui!.order - b.ui!.order));
}
