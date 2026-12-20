import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';
import type {
    ReasoningEffort, ReasoningModelMetadata, ResolveReasoningEffortOptions, ResolvedReasoningSelection,
} from './generated-model-types';

export * from './generated-model-types';

const FUNCTIONS = [
    'knownReasoningEfforts', 'getSupportedReasoningEfforts',
    'resolveReasoningEffort', 'resolveReasoningSelection',
] as const;

export type NativeSharedModelsAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function isSharedModelsAddon(addon: unknown): addon is NativeSharedModelsAddon {
    const candidate = addon as NativeSharedModelsAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

export function loadNativeSharedModels(): NativeSharedModelsAddon {
    const addon = loadNativeAddon();
    if (isSharedModelsAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the shared models capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeSharedModelsStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isSharedModelsAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing shared models capability' };
}

export function getSupportedReasoningEfforts(model: ReasoningModelMetadata | undefined): ReasoningEffort[] | undefined {
    return loadNativeSharedModels().getSupportedReasoningEfforts(model) ?? undefined;
}

export function resolveReasoningEffort(options: ResolveReasoningEffortOptions): ReasoningEffort | undefined {
    return loadNativeSharedModels().resolveReasoningEffort(options) ?? undefined;
}

export function resolveReasoningSelection(options: ResolveReasoningEffortOptions): ResolvedReasoningSelection {
    const selection = loadNativeSharedModels().resolveReasoningSelection(options);
    return {
        modelId: selection.modelId ?? undefined,
        reasoningEffort: selection.reasoningEffort ?? undefined,
    };
}
