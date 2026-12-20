import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';
import type { RalphContext, ChatStyle, ChatStylePromptOverrides, EditableChatStyle } from './generated-reference-types';
export type { DashboardChatReference, CanvasReferenceOwner, CanvasReference } from './generated-reference-types';
import type { CanvasReference, DashboardChatReference } from './generated-reference-types';
import { EDITABLE_CHAT_STYLES } from './generated-reference-types';
export * from './generated-reference-types';
const CAPABILITIES = ['referenceRalphContext', 'referenceThreadIndices', 'referenceHelperConstants', 'referenceChatStyle', 'referenceStyleValidation', 'referenceStyleOverrides', 'referenceStylePrompt', 'referenceThreadPayload', 'referenceThreadSearchText', 'referenceGrillingSubmission', 'referenceArtifactPath', 'referenceChatParse', 'referenceChatLink', 'referenceCanvasParse', 'referenceCanvasBuild', 'referenceRemoteBase', 'referenceRemotePath', 'referenceReceipt', 'referencePullRequestSettled'] as const;
type Addon = Pick<typeof Bindings, typeof CAPABILITIES[number]>;
function valid(value: unknown): value is Addon {
    const candidate = value as Addon | null;
    return !!candidate && CAPABILITIES.every(name => typeof candidate[name] === 'function');
}
export function loadNativeReference(): Addon {
    const addon = loadNativeAddon();
    if (valid(addon))
        return addon;
    throw new NativeAddonLoadError(`@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export reference helpers.\nRebuild it with \`npm run build:native -w packages/coc-native\`.`);
}
export function nativeReferenceStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    return !status.loaded || valid(loadNativeAddon()) ? status : { loaded: false, binaryPath: status.binaryPath, reason: 'Missing reference capability' };
}
export function isDashboardArtifactPath(value: unknown): value is string { return loadNativeReference().referenceArtifactPath(typeof value === 'string' ? value : '', typeof value === 'string'); }
export function parseDashboardChatReference(hash: string): DashboardChatReference | null { return loadNativeReference().referenceChatParse(hash) ?? null; }
export function buildDashboardChatReference(server: string | undefined, workspace: string | undefined, process: string): string { return loadNativeReference().referenceChatLink(server ?? '', workspace ?? '', process); }
export function buildDashboardArtifactReference(server: string | undefined, workspace: string | undefined, process: string, path: string): string { return loadNativeReference().referenceChatLink(server ?? '', workspace ?? '', process, path); }
export function parseCanvasReference(href: string): CanvasReference | null { return loadNativeReference().referenceCanvasParse(href); }
export function buildCanvasReference(reference: CanvasReference): string {
    const owner = reference.owner;
    return loadNativeReference().referenceCanvasBuild(JSON.stringify({
        canvasId: reference.canvasId, artifact: reference.artifact,
        owner: owner ? { serverIdentity: owner.serverIdentity, workspaceId: owner.workspaceId, processId: owner.processId } : undefined,
    }));
}
export function parseRemoteProxyPath(url: string): {
    endpoint: string;
    path: string;
} | undefined { return loadNativeReference().referenceRemotePath(url) ?? undefined; }
export function dashboardRemoteBaseUrl(baseUrl: string, pageOrigin?: string): string { return loadNativeReference().referenceRemoteBase(baseUrl, pageOrigin); }
function object(value: unknown): Record<string, unknown> | undefined { return value && typeof value === 'object' ? value as Record<string, unknown> : undefined; }
function field(value: unknown, key: string): unknown { return value == null ? undefined : (value as Record<string, unknown>)[key]; }
export function getRalphContext(source: {
    payload?: unknown;
    metadata?: unknown;
} | null | undefined): RalphContext | null {
    const addon = loadNativeReference();
    const payload = field(field(source?.payload, 'context'), 'ralph');
    if (addon.referenceRalphContext(object(payload) !== undefined, false) === 0)
        return payload as RalphContext;
    const metadata = field(source?.metadata, 'ralph');
    return addon.referenceRalphContext(false, object(metadata) !== undefined) === 1 ? metadata as RalphContext : null;
}
export function isRalphTask(source: {
    payload?: unknown;
    metadata?: unknown;
} | null | undefined): boolean { return getRalphContext(source) !== null; }
export function buildRalphGrillingSubmission(input: {
    prompt: string;
    sessionId: string;
    skills?: string[];
}): {
    mode: 'ask';
    prompt: string;
    context: {
        skills: string[];
        ralph: {
            phase: 'grilling';
            sessionId: string;
        };
    };
} { return loadNativeReference().referenceGrillingSubmission(input.prompt, input.sessionId, input.skills ?? []); }
export function isChatStyle(value: unknown): value is ChatStyle { return loadNativeReference().referenceChatStyle(typeof value === 'string' ? value : '', false); }
export function isEditableChatStyle(value: unknown): value is EditableChatStyle { return loadNativeReference().referenceChatStyle(typeof value === 'string' ? value : '', true); }
export function validateChatStylePromptOverrides(value: unknown): string | undefined {
    const entries = value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : null;
    const facts = value == null ? null : entries?.map(([, prompt]) => ({ nullish: prompt == null, string: typeof prompt === 'string', length: typeof prompt === 'string' ? prompt.length : 0 })) ?? false;
    return loadNativeReference().referenceStyleValidation(JSON.stringify(facts), entries?.map(([key]) => key) ?? []) ?? undefined;
}
function styleValues(value: unknown): Bindings.ReferenceStyleValue[] {
    const record = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
    return EDITABLE_CHAT_STYLES.flatMap(style => { const prompt = record[style]; return typeof prompt === 'string' ? [{ style, prompt }] : []; });
}
export function normalizeChatStylePromptOverrides(value: unknown): ChatStylePromptOverrides {
    return Object.fromEntries(loadNativeReference().referenceStyleOverrides(styleValues(value)).map(({ style, prompt }) => [style, prompt]));
}
export function resolveChatStylePrompt(style: ChatStyle | string, overrides: unknown): string | undefined {
    const addon = loadNativeReference();
    if (!addon.referenceChatStyle(typeof style === 'string' ? style : '', true))
        return undefined;
    return addon.referenceStylePrompt(style, styleValues(overrides)) ?? undefined;
}
export function isThreadResultReceipt(value: string | null | undefined): boolean { return loadNativeReference().referenceReceipt(value ?? ''); }
export function parseThreadResultPayload(content: string | null | undefined): Record<string, unknown> | null {
    const json = loadNativeReference().referenceThreadPayload(content ?? '');
    return json == null ? null : JSON.parse(json);
}
export function threadResultEntries(payload: Record<string, unknown> | null): Record<string, unknown>[] {
    return loadNativeReference().referenceThreadIndices(payload === null, Array.isArray(payload?.results), Array.isArray(payload?.results) ? payload.results.map(entry => !!entry && typeof entry === 'object' && !Array.isArray(entry)) : [])
        .map(index => index === -1 ? payload! : (payload!.results as Record<string, unknown>[])[index]);
}
export function threadResultSearchText(content: string | null | undefined): string {
    const payload = parseThreadResultPayload(content);
    const text = (key: string) => typeof payload?.[key] === 'string' ? payload[key] : '';
    return loadNativeReference().referenceThreadSearchText(text('title'), text('reason'), text('summary'));
}
export function isPullRequestSettled(pr: {
    state?: string;
}): boolean { return loadNativeReference().referencePullRequestSettled(pr.state ?? ''); }
