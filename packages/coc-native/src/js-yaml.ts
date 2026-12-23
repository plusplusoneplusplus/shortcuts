/**
 * js-yaml 4's `load` and `dump` in Rust (`rust/core/src/{js_yaml,js_yaml_load}.rs`),
 * with its default schema: the config file, schedule files, `related.yaml` and
 * task frontmatter mean what they always did, and errors keep js-yaml's text
 * (reason, line, column and the source lines around it).
 *
 * There is no JavaScript fallback. Pinned by
 * `rust/core/tests/fixtures/js_yaml/`, recorded from js-yaml itself.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The exact addon slice this capability requires. */
export interface NativeYamlAddon {
    loadYaml: typeof Bindings.loadYaml;
    dumpYaml: typeof Bindings.dumpYaml;
}

/** Throws {@link NativeAddonLoadError} for a missing, unloadable or capability-stale binary. */
export function loadNativeYaml(): NativeYamlAddon {
    const addon = loadNativeAddon() as Partial<NativeYamlAddon> | null;
    if (typeof addon?.loadYaml === 'function' && typeof addon.dumpYaml === 'function') {
        return addon as NativeYamlAddon;
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the YAML capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** The one document in `text`; `undefined` when `text` is empty. Throws `YAMLException` for broken YAML. */
export function loadYaml(text: string): unknown {
    const addon = loadNativeYaml();
    try {
        return addon.loadYaml(text);
    } catch (error) {
        if (error instanceof Error) error.name = 'YAMLException';
        throw error;
    }
}

/**
 * `value` as YAML, exactly as js-yaml wrote it. Lines fold at `lineWidth`
 * (-1 never folds). `undefined` fields are dropped.
 */
export function dumpYaml(value: unknown, options: { lineWidth?: number } = {}): string {
    return loadNativeYaml().dumpYaml(JSON.stringify(value), options.lineWidth ?? 80);
}
