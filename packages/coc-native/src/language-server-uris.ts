/**
 * Language-server URI mapping, run natively
 * (`rust/core/src/language_servers/uri_mapping.rs`) with this host's `path`
 * and `url` rules. Was coc's `server/language-servers/uri-mapping.ts`; the
 * answers are the same.
 *
 * The browser addresses a document as `coc-file://<workspaceId>/<relative>`;
 * this maps it onto the host's `file://` URI and back, and refuses anything
 * outside the client's own workspace. Payloads cross as JSON text, so they
 * must be JSON values (LSP payloads always are).
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The slice of the addon this capability needs. */
export interface NativeLanguageServerUrisAddon {
    lspBrowserDocumentUri: typeof Bindings.lspBrowserDocumentUri;
    lspParseBrowserDocumentUri: typeof Bindings.lspParseBrowserDocumentUri;
    lspExternalResourceUri: typeof Bindings.lspExternalResourceUri;
    lspParseExternalResourceUri: typeof Bindings.lspParseExternalResourceUri;
    lspCollectUris: typeof Bindings.lspCollectUris;
    lspResolveWorkspaceDocument: typeof Bindings.lspResolveWorkspaceDocument;
    lspIsInsideRoot: typeof Bindings.lspIsInsideRoot;
    lspToServerUri: typeof Bindings.lspToServerUri;
    lspToBrowserUri: typeof Bindings.lspToBrowserUri;
    lspTranslateToServer: typeof Bindings.lspTranslateToServer;
    lspTranslateToBrowser: typeof Bindings.lspTranslateToBrowser;
}

function isUrisAddon(addon: unknown): addon is NativeLanguageServerUrisAddon {
    const candidate = addon as Partial<NativeLanguageServerUrisAddon> | null;
    return typeof candidate?.lspTranslateToBrowser === 'function' && typeof candidate.lspToServerUri === 'function';
}

let cached: NativeLanguageServerUrisAddon | undefined;

/** Required URI-mapping capability; a missing or stale addon is a hard error. */
export function loadNativeLanguageServerUris(): NativeLanguageServerUrisAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isUrisAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the language-server URI mapping capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Scheme used for every document the browser owns. */
export const BROWSER_URI_SCHEME = 'coc-file';

/** Scheme for a read-only file outside every workspace, named by a capability id. */
export const EXTERNAL_URI_SCHEME = 'coc-lsp-external';

/** Why a document path or URI could not be mapped to a host file. */
export type UriMappingFailure = 'empty-path' | 'absolute-path' | 'escapes-workspace' | 'foreign-workspace' | 'unsupported-scheme';

export type ResolvedDocument = { ok: true; relativePath: string; absolutePath: string; uri: string };
export type DocumentResolution = ResolvedDocument | { ok: false; reason: UriMappingFailure };
export type UriTranslation = { ok: true; value: unknown } | { ok: false; uri: string };

/** Browser-facing identity of a document. */
export function browserDocumentUri(workspaceId: string, relativePath: string): string {
    return loadNativeLanguageServerUris().lspBrowserDocumentUri(workspaceId, relativePath);
}

/** Inverse of {@link browserDocumentUri}; undefined for any other URI. */
export function parseBrowserDocumentUri(uri: string): { workspaceId: string; relativePath: string } | undefined {
    return loadNativeLanguageServerUris().lspParseBrowserDocumentUri(uri) ?? undefined;
}

/** Browser-facing URI for an issued external-source capability. */
export function externalResourceUri(resourceId: string, displayName: string): string {
    return loadNativeLanguageServerUris().lspExternalResourceUri(resourceId, displayName);
}

/** Inverse of {@link externalResourceUri}; undefined for any other URI. */
export function parseExternalResourceUri(uri: string): { resourceId: string; displayName: string } | undefined {
    return loadNativeLanguageServerUris().lspParseExternalResourceUri(uri) ?? undefined;
}

/** Every URI-keyed string in an LSP payload, in walk order. */
export function collectUris(value: unknown): string[] {
    const json = JSON.stringify(value);
    return json === undefined ? [] : loadNativeLanguageServerUris().lspCollectUris(json);
}

/**
 * Resolve a workspace-relative path against its root, refusing anything that
 * leaves the workspace. Returns the host `file://` URI to send to the server.
 */
export function resolveWorkspaceDocument(workspaceRoot: string, relativePath: string): DocumentResolution {
    const resolved = loadNativeLanguageServerUris().lspResolveWorkspaceDocument(workspaceRoot, relativePath);
    return resolved.ok
        ? { ok: true, relativePath: resolved.relativePath!, absolutePath: resolved.absolutePath!, uri: resolved.uri! }
        : { ok: false, reason: resolved.reason as UriMappingFailure };
}

/**
 * True when `candidate` is the root itself or lives beneath it. `windows`
 * picks `path.win32` (true) or POSIX (false) rules instead of this host's.
 */
export function isInsideRoot(root: string, candidate: string, options: { windows?: boolean } = {}): boolean {
    return loadNativeLanguageServerUris().lspIsInsideRoot(root, candidate, options.windows);
}

/** Host `file://` URI for a browser document URI of this workspace, or why it is refused. */
export function toServerUri(
    uri: string,
    workspaceId: string,
    workspaceRoot: string,
): { ok: true; uri: string } | { ok: false; reason: UriMappingFailure } {
    const mapped = loadNativeLanguageServerUris().lspToServerUri(uri, workspaceId, workspaceRoot);
    return mapped.ok ? { ok: true, uri: mapped.uri! } : { ok: false, reason: mapped.reason as UriMappingFailure };
}

/**
 * Browser URI for a host URI. A `file://` URI inside the workspace becomes a
 * `coc-file://` document; anything else is returned untouched.
 */
export function toBrowserUri(uri: string, workspaceId: string, workspaceRoot: string): string {
    return loadNativeLanguageServerUris().lspToBrowserUri(uri, workspaceId, workspaceRoot);
}

/**
 * Copy of an inbound (browser → server) payload with every URI field mapped
 * by {@link toServerUri}. A URI that does not map rejects the whole payload.
 */
export function translateUrisToServer(value: unknown, workspaceId: string, workspaceRoot: string): UriTranslation {
    const json = JSON.stringify(value);
    if (json === undefined) {
        return { ok: true, value };
    }
    const translated = loadNativeLanguageServerUris().lspTranslateToServer(json, workspaceId, workspaceRoot);
    return translated.ok ? { ok: true, value: JSON.parse(translated.valueJson!) } : { ok: false, uri: translated.uri! };
}

/**
 * Copy of an outbound (server → browser) payload with every URI field mapped
 * by {@link toBrowserUri}. A URI the mapping leaves as it was is replaced
 * from `external` when that names it.
 */
export function translateUrisToBrowser(
    value: unknown,
    workspaceId: string,
    workspaceRoot: string,
    external?: ReadonlyMap<string, string>,
): unknown {
    const json = JSON.stringify(value);
    if (json === undefined) {
        return value;
    }
    const map = external && external.size > 0 ? Object.fromEntries(external) : undefined;
    return JSON.parse(loadNativeLanguageServerUris().lspTranslateToBrowser(json, workspaceId, workspaceRoot, map));
}

/** The `textDocument.uri` an LSP payload names, when it names one. */
export function textDocumentUri(params: unknown): string | undefined {
    if (!params || typeof params !== 'object' || !('textDocument' in params)) {
        return undefined;
    }
    const textDocument = params.textDocument;
    if (!textDocument || typeof textDocument !== 'object' || !('uri' in textDocument)) {
        return undefined;
    }
    return typeof textDocument.uri === 'string' ? textDocument.uri : undefined;
}
