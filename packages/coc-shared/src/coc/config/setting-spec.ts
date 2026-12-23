/**
 * Building blocks for CONFIG_SPEC (config-spec.ts): the leaf helpers that
 * declare one config setting, the type-level mappers that derive CLIConfig /
 * ResolvedCLIConfig from the spec tree, and the runtime walkers that derive
 * defaults and flat leaf lists from it.
 *
 * Like the spec itself, this module must stay free of Node and zod imports —
 * it is bundled into the dashboard SPA client.
 */

import type { AdminConfigFieldRuntime } from '../contracts/admin';
import type {
    AdminSettingUiSpec,
    AdminSettingValueSpec,
} from './admin-setting-definitions';

// ── leaves ────────────────────────────────────────────────────────────────────

/** Everything a spec leaf declares about one setting (its key is its path). */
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
     * `rust/core/src/config_file/resolve.rs` in coc-native owns its resolution.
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

const LEAF = Symbol('configSettingLeaf');

/**
 * One setting in CONFIG_SPEC. `File`/`Resolved` are phantom types (config-file
 * and resolved value types); `Req` says whether the leaf is always present
 * after resolve (it has a default).
 */
export type SettingLeaf<File = unknown, Resolved = File, Req extends boolean = boolean> = SettingSpec & {
    readonly [LEAF]: true;
    /** Phantom — never set at runtime. */
    readonly __types: { file: File; resolved: Resolved; required: Req };
};

/** A nested tree of setting leaves, shaped like config.yaml. */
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

export function isSettingLeaf(node: SpecTree[string]): node is SettingLeaf<any, any, boolean> {
    return (node as { [LEAF]?: true })[LEAF] === true;
}

/** Declare a setting from a full value spec. */
export function setting<V extends AdminSettingValueSpec, D>(
    spec: Omit<SettingSpec, 'value' | 'default'> & { value: V; default: D },
): SettingLeaf<ValueTypeOf<V>, ValueTypeOf<V>, IsRequiredDefault<D>> {
    return { ...spec, [LEAF]: true } as unknown as SettingLeaf<ValueTypeOf<V>, ValueTypeOf<V>, IsRequiredDefault<D>>;
}

type Flags = Omit<SettingSpec, 'value' | 'default'>;

export function bool<D extends boolean | undefined>(spec: Flags & { default: D }) {
    return setting({ ...spec, value: { kind: 'boolean' } });
}

export function str<D extends string | undefined>(spec: Flags & { default: D }) {
    return setting({ ...spec, value: { kind: 'string' } });
}

type NumberConstraints = Omit<Extract<AdminSettingValueSpec, { kind: 'number' }>, 'kind'>;
const NUMBER_CONSTRAINT_KEYS = ['integer', 'gt', 'min', 'max', 'nullable', 'message'] as const;

export function num<D extends number | undefined>(spec: Flags & NumberConstraints & { default: D }) {
    const value: Record<string, unknown> = { kind: 'number' };
    const rest: Record<string, unknown> = { ...spec };
    for (const key of NUMBER_CONSTRAINT_KEYS) {
        if (key in rest) {
            value[key] = rest[key];
            delete rest[key];
        }
    }
    return setting({ ...(rest as Flags & { default: D }), value: value as { kind: 'number' } });
}

type EnumOptions = Omit<Extract<AdminSettingValueSpec, { kind: 'enum' }>, 'kind' | 'values'>;

export function enumOf<E extends string, D extends E | undefined>(
    spec: Flags & EnumOptions & { values: readonly E[]; default: D },
): SettingLeaf<E, E, IsRequiredDefault<D>> {
    const { values, nullable, message, ...rest } = spec;
    const value: Extract<AdminSettingValueSpec, { kind: 'enum' }> = { kind: 'enum', values };
    if (nullable !== undefined) value.nullable = nullable;
    if (message !== undefined) value.message = message;
    return setting({ ...rest, value }) as unknown as SettingLeaf<E, E, IsRequiredDefault<D>>;
}

/** A structured or specially validated setting; give it a type with `typed`. */
export function custom<D>(
    spec: Flags & { default: D; validate?: (value: unknown) => string | undefined },
) {
    const { validate, ...rest } = spec;
    return setting({ ...rest, value: { kind: 'custom', validate } });
}

/** Give a leaf explicit config-file / resolved value types. */
export function typed<File, Resolved = File>() {
    return <L extends SettingLeaf<any, any, boolean>>(leaf: L): SettingLeaf<File, Resolved, L['__types']['required']> =>
        leaf as unknown as SettingLeaf<File, Resolved, L['__types']['required']>;
}

// ── type derivation ───────────────────────────────────────────────────────────

type Simplify<T> = { [K in keyof T]: T[K] } & {};

/** A section is present after resolve when any leaf under it is. */
type IsRequired<S> = S extends SettingLeaf<any, any, infer Req>
    ? Req
    : true extends { [K in keyof S]: IsRequired<S[K]> }[keyof S] ? true : false;

/** Config-file shape: every section and leaf optional. */
export type FileConfigOf<S> = {
    -readonly [K in keyof S]?: S[K] extends SettingLeaf<infer F, any, any> ? F : FileConfigOf<S[K]>;
};

type ResolvedValueOf<S> = S extends SettingLeaf<any, infer R, any> ? R : ResolvedConfigOf<S>;

/** Resolved shape: leaves with defaults (and sections holding one) are required. */
export type ResolvedConfigOf<S> = Simplify<
    { -readonly [K in keyof S as IsRequired<S[K]> extends true ? K : never]: ResolvedValueOf<S[K]> }
    & { -readonly [K in keyof S as IsRequired<S[K]> extends true ? never : K]?: ResolvedValueOf<S[K]> }
>;

// ── runtime walkers ───────────────────────────────────────────────────────────

/** Every leaf with its dot-notation key, in spec order. */
export function flattenSpec(tree: SpecTree, prefix = ''): Array<{ key: string; leaf: SettingLeaf }> {
    const out: Array<{ key: string; leaf: SettingLeaf }> = [];
    for (const [name, node] of Object.entries(tree)) {
        const key = prefix ? `${prefix}.${name}` : name;
        if (isSettingLeaf(node)) {
            out.push({ key, leaf: node });
        } else {
            out.push(...flattenSpec(node, key));
        }
    }
    return out;
}

function cloneDefault(value: unknown): unknown {
    return typeof value === 'object' && value !== null ? JSON.parse(JSON.stringify(value)) : value;
}

/**
 * Build the default resolved config: every leaf with a defined default, and
 * every section that holds one. Inside a section, a generically merged
 * file-only leaf without a default is kept as present-as-undefined, matching
 * the shape the resolved-config merge produces.
 */
export function buildSpecDefaults(tree: SpecTree, nested = false): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [name, node] of Object.entries(tree)) {
        if (isSettingLeaf(node)) {
            if (node.default !== undefined) {
                out[name] = cloneDefault(node.default);
            } else if (nested && node.runtime === undefined && !node.customMerge) {
                out[name] = undefined;
            }
        } else {
            const section = buildSpecDefaults(node, true);
            if (Object.values(section).some(value => value !== undefined)) out[name] = section;
        }
    }
    return out;
}
