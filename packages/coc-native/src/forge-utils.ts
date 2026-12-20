import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

const FUNCTIONS = [
    'forgeCompareVersions', 'forgeExtractJson', 'forgeParseAiResponse', 'forgeTemplateSubstitute',
    'forgeTemplateVariables', 'forgeTemplateHasVariables', 'forgeMessagePreview', 'forgeReplyPreview',
    'forgeFinalReplyText', 'forgeLatestNoteText', 'forgePasteThreshold', 'forgeSniffContentExtension',
    'forgeSeparateQuestionFromPaste', 'forgeBuildPasteFileReference',
] as const;

export type NativeForgeUtilsAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function isForgeUtilsAddon(addon: unknown): addon is NativeForgeUtilsAddon {
    const candidate = addon as NativeForgeUtilsAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

export function loadNativeForgeUtils(): NativeForgeUtilsAddon {
    const addon = loadNativeAddon();
    if (isForgeUtilsAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the forge utils capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeForgeUtilsStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isForgeUtilsAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing forge utils capability' };
}

/** -1, 0 or 1; undefined when either side is not a `major[.minor[.patch]]` version. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 | undefined {
    if (typeof a !== 'string' || typeof b !== 'string') return undefined;
    return (loadNativeForgeUtils().forgeCompareVersions(a, b) ?? undefined) as -1 | 0 | 1 | undefined;
}

/** JSON text inside an AI reply (fenced, inline, repaired, or built from `key: value` lines). */
export function extractJSON(response: string): string | null {
    if (!response || typeof response !== 'string') return null;
    return loadNativeForgeUtils().forgeExtractJson(response);
}

/** The requested fields of an AI reply; fields it lacks are null. Throws when nothing parses. */
export function parseAIResponse(response: string, outputFields: string[]): Record<string, unknown> {
    const parsed = loadNativeForgeUtils().forgeParseAiResponse(response, outputFields);
    const result: Record<string, unknown> = {};
    for (const { name, json } of parsed) result[name] = JSON.parse(json);
    return result;
}

export interface TemplateSubstituteOptions {
    strict: boolean;
    preserveMissing: boolean;
    preserveSpecial: boolean;
}

/** Substitute `{{name}}` placeholders; `render` gives the text for a present variable. Returns the missing name in strict mode instead of text. */
export function substituteTemplate(
    template: string,
    variables: Record<string, unknown>,
    options: TemplateSubstituteOptions,
): { text: string } | { missingVariable: string } {
    const native = loadNativeForgeUtils();
    const values: Record<string, string> = {};
    for (const name of native.forgeTemplateVariables(template, false)) {
        if (!(name in variables)) continue;
        const value = variables[name];
        values[name] = value === null || value === undefined ? ''
            : typeof value === 'object' ? JSON.stringify(value) : String(value);
    }
    const result = native.forgeTemplateSubstitute(
        template, values, options.strict, options.preserveMissing, options.preserveSpecial);
    return result.missingVariable !== undefined && result.missingVariable !== null
        ? { missingVariable: result.missingVariable }
        : { text: result.text ?? '' };
}

export function templateVariables(template: string, excludeSpecial: boolean): string[] {
    return loadNativeForgeUtils().forgeTemplateVariables(template, excludeSpecial);
}

export function templateHasVariables(template: string): boolean {
    return loadNativeForgeUtils().forgeTemplateHasVariables(template);
}

/** A one-line, markdown-stripped preview, or undefined when nothing visible is left. */
export function computeMessagePreview(content: string | undefined | null, maxLength: number = 120): string | undefined {
    return loadNativeForgeUtils().forgeMessagePreview(content, maxLength) ?? undefined;
}

export function computeReplyPreview(content: string | undefined | null): string | undefined {
    return loadNativeForgeUtils().forgeReplyPreview(content) ?? undefined;
}

type TurnRecord = Record<string, unknown>;

/** Final text of the latest request; undefined when `turns` has no response to it. */
export function finalReplyText(turns: readonly TurnRecord[]): string | undefined {
    return loadNativeForgeUtils().forgeFinalReplyText(turns as TurnRecord[]) ?? undefined;
}

export function latestNoteText(turns: readonly TurnRecord[]): string {
    return loadNativeForgeUtils().forgeLatestNoteText(turns as TurnRecord[]);
}

export function pasteThreshold(): number {
    return loadNativeForgeUtils().forgePasteThreshold();
}

export function sniffContentExtension(content: string): string {
    return loadNativeForgeUtils().forgeSniffContentExtension(content);
}

export function separateQuestionFromPaste(text: string): { question: string | undefined; pastedContent: string } {
    const { question, pastedContent } = loadNativeForgeUtils().forgeSeparateQuestionFromPaste(text);
    return { question: question ?? undefined, pastedContent };
}

export function buildPasteFileReference(filePath: string, charCount: number, questionPrefix?: string): string {
    return loadNativeForgeUtils().forgeBuildPasteFileReference(filePath, charCount, questionPrefix);
}
