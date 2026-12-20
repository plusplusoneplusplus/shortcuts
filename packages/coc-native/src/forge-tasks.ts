import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

const FUNCTIONS = [
    'forgeTasksParseFileName', 'forgeTasksSanitizeFileName', 'forgeTasksBuildCreatePrompt',
    'forgeTasksBuildCreatePromptWithName', 'forgeTasksBuildFromFeaturePrompt',
    'forgeTasksApplyDeepPrefix', 'forgeTasksBuildAutoFolderBlock', 'forgeTasksBuildSystemPrompt',
    'forgeTasksCleanAiResponse', 'forgeTasksCreatedFileCandidates',
    'forgeTasksParseDiscoveryResponse', 'forgeTasksBuildDiscoveryPrompt',
] as const;

export type NativeForgeTasksAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function isForgeTasksAddon(addon: unknown): addon is NativeForgeTasksAddon {
    const candidate = addon as NativeForgeTasksAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

export function loadNativeForgeTasks(): NativeForgeTasksAddon {
    const addon = loadNativeAddon();
    if (isForgeTasksAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the forge tasks capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeForgeTasksStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isForgeTasksAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing forge tasks capability' };
}

/** `task1.plan.md` to `{ baseName: 'task1', docType: 'plan' }`. */
export function forgeTasksParseFileName(fileName: string): { baseName: string; docType?: string } {
    const [baseName, docType] = loadNativeForgeTasks().forgeTasksParseFileName(fileName);
    return { baseName: baseName as string, docType: docType ?? undefined };
}

export function forgeTasksSanitizeFileName(name: string): string {
    return loadNativeForgeTasks().forgeTasksSanitizeFileName(name);
}

/** Paths must already use forward slashes. */
export function forgeTasksBuildCreatePrompt(description: string, targetPath: string): string {
    return loadNativeForgeTasks().forgeTasksBuildCreatePrompt(description, targetPath);
}

export function forgeTasksBuildCreatePromptWithName(
    name: string | undefined,
    description: string,
    targetPath: string,
    autoFolder?: { tasksRoot: string; existingFolders: string[] },
): string {
    return loadNativeForgeTasks().forgeTasksBuildCreatePromptWithName(
        name, description, targetPath, autoFolder?.tasksRoot, autoFolder?.existingFolders,
    );
}

export function forgeTasksBuildFromFeaturePrompt(
    context: { description?: string; planContent?: string; specContent?: string; relatedFiles?: string[] },
    focus: string,
    name: string | undefined,
    targetPath: string,
): string {
    return loadNativeForgeTasks().forgeTasksBuildFromFeaturePrompt(
        context.description, context.planContent, context.specContent, context.relatedFiles,
        focus, name, targetPath,
    );
}

export function forgeTasksApplyDeepPrefix(prompt: string): string {
    return loadNativeForgeTasks().forgeTasksApplyDeepPrefix(prompt);
}

export function forgeTasksBuildAutoFolderBlock(tasksRoot: string, existingFolders: string[]): string {
    return loadNativeForgeTasks().forgeTasksBuildAutoFolderBlock(tasksRoot, existingFolders);
}

export function forgeTasksBuildSystemPrompt(
    targetPath: string,
    autoFolder?: { tasksRoot?: string; existingFolders?: string[] },
): string {
    return loadNativeForgeTasks().forgeTasksBuildSystemPrompt(
        targetPath, autoFolder?.tasksRoot, autoFolder?.existingFolders,
    );
}

export function forgeTasksCleanAiResponse(response: string): string {
    return loadNativeForgeTasks().forgeTasksCleanAiResponse(response);
}

/** Markdown paths named in a reply, in the order they should be tried. */
export function forgeTasksCreatedFileCandidates(response: string, targetFolder: string): string[] {
    return loadNativeForgeTasks().forgeTasksCreatedFileCandidates(response, targetFolder);
}

export function forgeTasksParseDiscoveryResponse(response: string): Array<Record<string, unknown>> {
    return JSON.parse(loadNativeForgeTasks().forgeTasksParseDiscoveryResponse(response));
}

export function forgeTasksBuildDiscoveryPrompt(
    featureDescription: string,
    keywords: string[],
    scope: { includeSourceFiles: boolean; includeDocs: boolean; includeConfigFiles: boolean; includeGitHistory: boolean; maxCommits: unknown },
    workspaceRoot: string,
): string {
    return loadNativeForgeTasks().forgeTasksBuildDiscoveryPrompt(
        featureDescription, keywords,
        [!!scope.includeSourceFiles, !!scope.includeDocs, !!scope.includeConfigFiles, !!scope.includeGitHistory],
        `${scope.maxCommits}`, workspaceRoot,
    );
}
