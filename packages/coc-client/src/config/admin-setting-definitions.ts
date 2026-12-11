/**
 * Admin Setting Definitions — the admin-editable view of CONFIG_SPEC.
 *
 * Settings are declared once in config/config-spec.ts; the leaves that set
 * `runtime` become ADMIN_SETTING_DEFINITIONS, which drives:
 *   - PUT /api/admin/config validation + merge      (server/admin/admin-config-fields.ts)
 *   - runtime dashboard feature flags + SPA embed   (server/config/runtime-config-handler.ts, server/index.ts)
 *   - the admin Features card UI                    (coc-dashboard/src/react/admin/AdminPanel.tsx)
 *   - the generic contract test suite               (test/config/admin-setting-definitions.test.ts)
 *
 * This module must stay free of Node and zod imports — it is bundled into the
 * dashboard SPA client.
 */

import { CONFIG_SPEC } from './config-spec';
import { flattenSpec, type SettingSpec } from './setting-spec';
import type { CLIConfig } from './config-types';
import type { AdminConfigFieldRuntime } from '../contracts/admin';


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
        /** Required for admin-editable settings; file-only leaves may omit it. */
        validate?: (value: unknown) => string | undefined;
    };

// ── UI specs (admin Features card) ────────────────────────────────────────────

export type FeatureGroupId = 'dashboard' | 'uiGeneral' | 'uiChat' | 'editorFiles' | 'editorNotes' | 'devTools' | 'workItems' | 'aiModes' | 'review' | 'infrastructure' | 'sentinelMode' | 'sentinelTodos' | 'sentinelMessaging' | 'browserAutomation' | 'browserPages' | 'teamsBridge' | 'teamsOwnCommands' | 'teamsReactionDelegation' | 'teamsOutboundCompliance' | 'sandboxes' | 'voice';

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
    { id: 'sandboxes', heading: 'Sandboxes', testId: 'feature-group-sandboxes' },
    { id: 'voice', heading: 'Voice dictation', testId: 'feature-group-voice' },
];

export type AdminSettingBadge = 'restart' | 'experimental' | 'preview';

/**
 * Admin page a registry toggle is rendered on. Every id except `'teams'`,
 * `'browser'`, `'sandboxes'` and `'voice'` mirrors the matching SPA Configure → Settings
 * `SettingsSubTab`; `'teams'` is the Connectors → Teams page, `'browser'` the Admin → Browser
 * page, `'sandboxes'` the Admin → Sandboxes page and `'voice'` the Admin → Voice page. Kept local so this module stays free of SPA imports.
 */
export type FeatureSettingTab = 'ai' | 'chat' | 'sentinel' | 'appearance' | 'editors' | 'features' | 'integrations' | 'teams' | 'browser' | 'sandboxes' | 'voice';

export const FEATURE_SETTING_TABS: readonly FeatureSettingTab[] = ['ai', 'chat', 'sentinel', 'appearance', 'editors', 'features', 'integrations', 'teams', 'browser', 'sandboxes', 'voice'];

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
    control?: { type: 'select'; options: readonly { value: string; label: string }[] } | { type: 'workspace'; includeRepoGroups?: boolean } | { type: 'skill'; workspaceKey: string } | { type: 'textarea' } | { type: 'text'; placeholder?: string } | { type: 'number'; min?: number };
    testId: string;
}

// ── definition ────────────────────────────────────────────────────────────────

/** An admin-editable CONFIG_SPEC leaf, keyed by its flat dot-notation path. */
export type AdminSettingDefinition = Omit<SettingSpec, 'runtime' | 'sourceTracked'> & {
    /** Flat dot-notation key used in PUT /api/admin/config, e.g. 'cron.enabled'. */
    key: string;
    /** Runtime behavior: 'live' (immediate), 'reloadable', or 'restartRequired'. */
    runtime: AdminConfigFieldRuntime;
};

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
            return spec.validate ? spec.validate(value) : undefined;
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

// ── the registry ──────────────────────────────────────────────────────────────

/**
 * All admin-editable config settings: the CONFIG_SPEC leaves that declare a
 * `runtime`, in spec order.
 */
export const ADMIN_SETTING_DEFINITIONS: readonly AdminSettingDefinition[] = flattenSpec(CONFIG_SPEC)
    .filter(({ leaf }) => leaf.runtime !== undefined)
    .map(({ key, leaf }) => {
        if (leaf.value.kind === 'custom' && !leaf.value.validate) {
            throw new Error(`Admin setting '${key}' is custom but has no validate function`);
        }
        const { sourceTracked: _sourceTracked, ...def } = leaf;
        return { ...def, key, runtime: leaf.runtime! };
    });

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
