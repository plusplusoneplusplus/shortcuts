/** Generated from Rust setting contracts. Do not edit. */
declare const LEAF: unique symbol;
export type AdminConfigFieldRuntime = 'live' | 'reloadable' | 'restartRequired';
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

export type FeatureGroupId = 'dashboard' | 'uiGeneral' | 'uiChat' | 'editorFiles' | 'devTools' | 'aiModes' | 'review' | 'infrastructure' | 'browserAutomation' | 'browserPages' | 'teamsMessages' | 'teamsBridge' | 'teamsOwnCommands' | 'teamsReactionDelegation' | 'teamsOutboundCompliance' | 'sandboxes' | 'voice';

export interface FeatureGroupSpec {
    id: FeatureGroupId;
    heading: string;
    testId: string;
}

export type AdminSettingBadge = 'restart' | 'experimental' | 'preview';

export type FeatureSettingTab = 'ai' | 'chat' | 'appearance' | 'features' | 'integrations' | 'teamsMessages' | 'teams' | 'browser' | 'server' | 'sandboxes' | 'voice';

export interface AdminSettingUiSpec {
    /** Settings tab the row renders on. Defaults to `'features'` when omitted. */
    tab?: FeatureSettingTab;
    group: FeatureGroupId;
    /** Render order within the group (ascending). */
    order: number;
    label: string;
    hint: string;
    badge?: AdminSettingBadge;
    /** Rarely needed: listed in the page's closed Advanced section. */
    advanced?: boolean;
    /** Only render when this other (boolean) setting is currently on. */
    dependsOn?: string;
    /** Defaults to a toggle when omitted. */
    control?: { type: 'select'; options: readonly { value: string; label: string }[] } | { type: 'workspace'; includeRepoGroups?: boolean } | { type: 'skill'; workspaceKey: string } | { type: 'textarea' } | { type: 'text'; placeholder?: string } | { type: 'number'; min?: number };
    testId: string;
}

export type AdminSettingDefinition = Omit<SettingSpec, 'runtime' | 'sourceTracked'> & {
    /** Flat dot-notation key SettingService writes at SERVER scope, e.g. 'cron.enabled'. */
    key: string;
    /** Runtime behavior: 'live' (immediate), 'reloadable', or 'restartRequired'. */
    runtime: AdminConfigFieldRuntime;
};

export interface SettingSpec {
    value: AdminSettingValueSpec;
    /** Resolved default (undefined = absent after resolve). */
    default: unknown;
    /**
     * Runtime behavior of an admin-editable setting. A leaf WITH `runtime` is
     * admin-editable (it appears in ADMIN_SETTING_DEFINITIONS); a leaf without
     * it is file-only.
     */
    runtime?: AdminConfigFieldRuntime;
    /**
     * Value assumed when the config object has no value at the key (admin
     * settings only). Defaults to `default`; override only for
     * bootstrap-conservative flags that must read as off/legacy when absent
     * from a partial config.
     */
    absentFallback?: unknown;
    /** Property name in RuntimeDashboardConfig.features (admin settings only). */
    runtimeFlag?: string;
    /**
     * Skip the generic resolved-config merge for this key — a hand-written
     * namespace descriptor in namespace-registry.ts owns its resolution.
     * File-only leaves with customMerge are not source-tracked.
     */
    customMerge?: boolean;
    /** Rewrite an already-validated admin value before it is persisted. */
    normalize?: (value: unknown) => unknown;
    /** Admin Features card exposure. Omit for settings rendered bespoke elsewhere. */
    ui?: AdminSettingUiSpec;
    /**
     * File-only leaves only: report the key in per-field source tracking.
     * Defaults to true for generically merged leaves.
     */
    sourceTracked?: boolean;
}

export type SettingLeaf<File = unknown, Resolved = File, Req extends boolean = boolean> = SettingSpec & {
    readonly [LEAF]: true;
    /** Phantom — never set at runtime. */
    readonly __types: { file: File; resolved: Resolved; required: Req };
};

export interface SpecTree {
    readonly [key: string]: SettingLeaf<any, any, boolean> | SpecTree;
}

type IsRequiredDefault<D> = [D] extends [undefined] ? false : true;

type ValueTypeOf<V> =
    V extends { kind: 'boolean' } ? boolean
        : V extends { kind: 'string' } ? string
            : V extends { kind: 'number' } ? number
                : V extends { kind: 'enum'; values: readonly (infer E)[] } ? E
                    : unknown;

type Flags = Omit<SettingSpec, 'value' | 'default'>;

type NumberConstraints = Omit<Extract<AdminSettingValueSpec, { kind: 'number' }>, 'kind'>;

type EnumOptions = Omit<Extract<AdminSettingValueSpec, { kind: 'enum' }>, 'kind' | 'values'>;

type Simplify<T> = { [K in keyof T]: T[K] } & {};

type IsRequired<S> = S extends SettingLeaf<any, any, infer Req>
    ? Req
    : true extends { [K in keyof S]: IsRequired<S[K]> }[keyof S] ? true : false;

export type FileConfigOf<S> = {
    -readonly [K in keyof S]?: S[K] extends SettingLeaf<infer F, any, any> ? F : FileConfigOf<S[K]>;
};

type ResolvedValueOf<S> = S extends SettingLeaf<any, infer R, any> ? R : ResolvedConfigOf<S>;

export type ResolvedConfigOf<S> = Simplify<
    { -readonly [K in keyof S as IsRequired<S[K]> extends true ? K : never]: ResolvedValueOf<S[K]> }
    & { -readonly [K in keyof S as IsRequired<S[K]> extends true ? never : K]?: ResolvedValueOf<S[K]> }
>;
