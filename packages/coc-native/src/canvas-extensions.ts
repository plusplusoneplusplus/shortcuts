/**
 * Canvas-extension storage and planning, in Rust
 * (`rust/core/src/canvas_extensions/`): where an owner's session state and
 * generated packages live, the extension folder scan, saved instance record
 * checks, generated package staging and publication records, the
 * managed-path guard, and the `session.mcp.list` mapping. Was coc's
 * `server/canvas-extensions/` `session-workspace`, `instance-records`,
 * `tool-metadata` and most of `discovery`, `generated-packages` and
 * `mcp-server-list`. coc keeps the extension host, the Node child
 * processes, the owner operation queue and the publication orchestration.
 *
 * Package records cross as JSON text so their key order survives. Thrown
 * errors keep the TypeScript's class, message and Node `code`; where the
 * TypeScript reported `JSON.parse`'s own message, this wrapper asks
 * `JSON.parse` for it. There is no JavaScript fallback.
 *
 * Pinned by `rust/core/tests/fixtures/canvas_extensions/golden.json`,
 * recorded from the pre-port TypeScript.
 */

import { randomUUID } from 'node:crypto';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The exact addon slice this module requires. */
export interface NativeCanvasExtensionsAddon {
    canvasExtSessionWorkspacePath: typeof Bindings.canvasExtSessionWorkspacePath;
    canvasExtListSessionOwners: typeof Bindings.canvasExtListSessionOwners;
    canvasExtDiscoverDirectory: typeof Bindings.canvasExtDiscoverDirectory;
    canvasExtCheckInstance: typeof Bindings.canvasExtCheckInstance;
    canvasExtGeneratedKeyPrefix: typeof Bindings.canvasExtGeneratedKeyPrefix;
    canvasExtGeneratedOwnerRoot: typeof Bindings.canvasExtGeneratedOwnerRoot;
    canvasExtGeneratedPackageRoot: typeof Bindings.canvasExtGeneratedPackageRoot;
    canvasExtGeneratedExtensionKey: typeof Bindings.canvasExtGeneratedExtensionKey;
    canvasExtAssertManagedPath: typeof Bindings.canvasExtAssertManagedPath;
    canvasExtRemoveManagedPath: typeof Bindings.canvasExtRemoveManagedPath;
    canvasExtReadGeneratedPackage: typeof Bindings.canvasExtReadGeneratedPackage;
    canvasExtListGeneratedPackages: typeof Bindings.canvasExtListGeneratedPackages;
    canvasExtWriteGeneratedPublication: typeof Bindings.canvasExtWriteGeneratedPublication;
    canvasExtReadSource: typeof Bindings.canvasExtReadSource;
    canvasExtStageGeneratedPackage: typeof Bindings.canvasExtStageGeneratedPackage;
    canvasMcpServerStatuses: typeof Bindings.canvasMcpServerStatuses;
}

const EXPORTS = [
    'canvasExtSessionWorkspacePath', 'canvasExtListSessionOwners', 'canvasExtDiscoverDirectory', 'canvasExtCheckInstance',
    'canvasExtGeneratedKeyPrefix', 'canvasExtGeneratedOwnerRoot', 'canvasExtGeneratedPackageRoot',
    'canvasExtGeneratedExtensionKey', 'canvasExtAssertManagedPath', 'canvasExtRemoveManagedPath',
    'canvasExtReadGeneratedPackage', 'canvasExtListGeneratedPackages', 'canvasExtWriteGeneratedPublication',
    'canvasExtReadSource', 'canvasExtStageGeneratedPackage', 'canvasMcpServerStatuses',
] as const;

let cached: NativeCanvasExtensionsAddon | undefined;

/** Throws {@link NativeAddonLoadError} for a missing, unloadable or capability-stale binary. */
export function loadNativeCanvasExtensions(): NativeCanvasExtensionsAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && EXPORTS.every(name => typeof addon[name] === 'function')) {
        cached = addon as unknown as NativeCanvasExtensionsAddon;
        return cached;
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the canvas extensions capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

const ERROR_CLASSES: Record<string, ErrorConstructor> = { Error, TypeError, SyntaxError, RangeError };

/** The error the TypeScript threw, from the `[canvasext:<Class>:<code>] ` prefix. */
function rethrow(error: unknown): never {
    if (error instanceof Error) {
        const match = /^\[canvasext:([A-Za-z]+)(?::([A-Z0-9_]+))?\] ([\s\S]*)$/.exec(error.message);
        if (match) {
            // A publication `JSON.parse` rejects: let V8 word the SyntaxError.
            if (match[2] === 'JSON_SYNTAX') JSON.parse(match[3]);
            const rebuilt = new (ERROR_CLASSES[match[1]] ?? Error)(match[3]);
            if (match[2]) Object.defineProperty(rebuilt, 'code', { value: match[2], enumerable: true, writable: true, configurable: true });
            throw rebuilt;
        }
    }
    throw error;
}

function call<T>(fn: () => T): T {
    try {
        return fn();
    } catch (error) {
        return rethrow(error);
    }
}

async function callAsync<T>(fn: () => Promise<T>): Promise<T> {
    try {
        return await fn();
    } catch (error) {
        return rethrow(error);
    }
}

/**
 * Ill-formed UTF-16 cannot cross into Rust intact (it would arrive as
 * U+FFFD); the TypeScript's `Buffer` round trip rejected such an id.
 */
function assertOwnerId(owner: SessionOwner): void {
    if (Buffer.from(owner.processId, 'utf8').toString('utf8') !== owner.processId) {
        throw new Error('Invalid canvas conversation ID');
    }
}

// ============================================================================
// Shapes
// ============================================================================

/** A conversation that owns extension state. */
export interface SessionOwner {
    workspaceId: string;
    processId: string;
}

export interface DiscoveredCanvasExtension {
    extensionKey: string;
    generatedId?: string;
    skipSavedInstances?: boolean;
    name: string;
    /** Registered member workspace ID, or "global" for the user scope. */
    ownerWorkspaceId: string;
    extensionPath: string;
    /** Owning repository root, or the extension folder for user extensions. */
    cwd: string;
    description?: string;
    /** SHA-256 of the entry point and optional package metadata. */
    contentHash: string;
}

/** What a tab or tool asks the extension runtime to open. */
export interface CanvasInstanceRequest {
    canvasId: string;
    instanceId: string;
    input?: Record<string, unknown>;
}

/** Durable identity and reopen input. Runtime URLs are intentionally ephemeral. */
export interface CanvasExtensionInstance extends CanvasInstanceRequest {
    extensionKey: string;
    title: string;
    closed?: boolean;
    /** Only explicit runtime reloads change this marker; ordinary opens preserve it. */
    runtimeReload?: { id: string; error?: string };
}

/** The fields of a canvas record the instance helpers read. */
export interface CanvasExtensionSourceRecord {
    id: string;
    type: string;
    content: string;
}

/** The canvas store calls the instance helpers make. */
export interface CanvasExtensionRecordStore<R extends CanvasExtensionSourceRecord> {
    listCanvases(workspaceId: string, filter?: { processId?: string }): { id: string; type: string }[];
    getCanvas(workspaceId: string, id: string): R | undefined | null;
    deleteCanvas(workspaceId: string, id: string): unknown;
}

export interface CanvasExtensionRecord<R extends CanvasExtensionSourceRecord = CanvasExtensionSourceRecord> {
    canvas: R;
    instance: CanvasExtensionInstance;
}

export const GENERATED_SOURCE_BYTES = 512 * 1024;
export const GENERATED_ASSET_BYTES = 8 * 1024 * 1024;
export const GENERATED_PACKAGE_BYTES = 32 * 1024 * 1024;
export const GENERATED_ASSET_COUNT = 20;

export interface GeneratedAsset { path: string; sourcePath: string }
export interface GeneratedPublication {
    id: string;
    revision: string;
    contentHash: string;
    cwd: string;
    assets: string[];
    /** A crash during replacement requires explicit reload, never action replay. */
    status: 'committed' | 'failed' | 'deleting';
}
export interface GeneratedPackage extends GeneratedPublication {
    extension: DiscoveredCanvasExtension;
    sourcePath: string;
    assetPaths: { path: string; sourcePath: string }[];
}

/** Wire shape of the Copilot SDK `CurrentToolMetadata`, which the SDK does not export. */
export interface CanvasToolMetadata {
    name: string;
    description: string;
    mcpServerName?: string;
    mcpToolName?: string;
    input_schema?: Record<string, unknown> | boolean;
}

/** Wire shape of `session.tools.getCurrentMetadata`. The owner catalog lists executable tools. */
export interface CanvasToolMetadataResult {
    tools: CanvasToolMetadata[] | null;
}

/** Wire shape of the Copilot SDK `session.mcp.list` result (`McpServerList`), which the SDK does not export. */
export interface CanvasMcpServerList {
    servers: { name: string; status: 'pending' | 'disabled' | 'connected' | 'failed'; source: 'user' | 'workspace'; error?: string }[];
}

// ============================================================================
// Session workspaces
// ============================================================================

/** `<dataDir>/repos/<workspaceId>/canvas-ext/session-state/p-<hex(processId)>`. */
export function sessionWorkspacePath(dataDir: string, owner: SessionOwner): string {
    assertOwnerId(owner);
    const native = loadNativeCanvasExtensions();
    return call(() => native.canvasExtSessionWorkspacePath(dataDir, owner.workspaceId, owner.processId));
}

/** Enumerate persisted owners even when their extension runtimes have stopped. */
export async function listSessionWorkspaceOwners(dataDir: string): Promise<SessionOwner[]> {
    const native = loadNativeCanvasExtensions();
    const owners = await callAsync(() => native.canvasExtListSessionOwners(dataDir));
    return owners.map(({ workspaceId, processId }) => ({ workspaceId, processId }));
}

// ============================================================================
// Discovery
// ============================================================================

/**
 * One extensions directory: each child folder with `extension.mjs`, `.cjs`
 * or `.js` (first present wins), in `localeCompare` order. Reads metadata
 * only; importing an extension belongs to the runtime host.
 */
export async function discoverCanvasExtensionDirectory(
    directory: string, ownerWorkspaceId: string, repoRoot?: string,
): Promise<DiscoveredCanvasExtension[]> {
    const native = loadNativeCanvasExtensions();
    const found = await callAsync(() => native.canvasExtDiscoverDirectory(directory, ownerWorkspaceId, repoRoot));
    return found.map(({ extensionKey, name, ownerWorkspaceId: owner, extensionPath, cwd, description, contentHash }) => ({
        extensionKey, name, ownerWorkspaceId: owner, extensionPath, cwd, ...(description ? { description } : {}), contentHash,
    }));
}

// ============================================================================
// Instance records
// ============================================================================

export function readCanvasExtensionInstance(canvas: CanvasExtensionSourceRecord): CanvasExtensionInstance {
    const verdict = loadNativeCanvasExtensions().canvasExtCheckInstance(canvas.type, canvas.content);
    if (verdict === 'not-extension') throw new Error('Not a Copilot extension canvas');
    if (verdict === 'invalid') throw new Error(`Invalid canvas extension record: ${canvas.id}`);
    // `syntax` throws JSON.parse's own SyntaxError here.
    return JSON.parse(canvas.content) as CanvasExtensionInstance;
}

export function listCanvasExtensionInstances<R extends CanvasExtensionSourceRecord>(
    store: CanvasExtensionRecordStore<R>, owner: SessionOwner,
): CanvasExtensionRecord<R>[] {
    return store.listCanvases(owner.workspaceId, { processId: owner.processId })
        .filter(canvas => canvas.type === 'copilot-extension')
        .map(descriptor => {
            const canvas = store.getCanvas(owner.workspaceId, descriptor.id);
            if (!canvas) throw new Error(`Canvas disappeared: ${descriptor.id}`);
            return { canvas, instance: readCanvasExtensionInstance(canvas) };
        });
}

/** Registry hydration restores open instances only, scoped to the exact conversation. */
export function loadCanvasExtensionInstances<R extends CanvasExtensionSourceRecord>(
    store: CanvasExtensionRecordStore<R>, owner: SessionOwner, extensionKey: string,
): CanvasInstanceRequest[] {
    return listCanvasExtensionInstances(store, owner)
        .filter(({ instance }) => instance.extensionKey === extensionKey && !instance.closed)
        .map(({ instance: { canvasId, instanceId, input } }) => ({ canvasId, instanceId, ...(input ? { input } : {}) }));
}

/** Conversation deletion removes generated identities even if their package cleanup previously failed. */
export function deleteGeneratedCanvasRecords<R extends CanvasExtensionSourceRecord>(
    store: CanvasExtensionRecordStore<R>, owner: SessionOwner,
): string[] {
    const prefix = loadNativeCanvasExtensions().canvasExtGeneratedKeyPrefix(owner.workspaceId, owner.processId);
    const records = listCanvasExtensionInstances(store, owner).filter(record => record.instance.extensionKey.startsWith(prefix));
    for (const record of records) store.deleteCanvas(owner.workspaceId, record.canvas.id);
    return records.map(record => record.canvas.id);
}

// ============================================================================
// Generated packages
// ============================================================================

export function generatedOwnerRoot(dataDir: string, owner: SessionOwner): string {
    assertOwnerId(owner);
    const native = loadNativeCanvasExtensions();
    return call(() => native.canvasExtGeneratedOwnerRoot(dataDir, owner.workspaceId, owner.processId));
}

export function generatedPackageRoot(dataDir: string, owner: SessionOwner, id: string): string {
    const native = loadNativeCanvasExtensions();
    // The package ID is checked before the owner, as before.
    call(() => native.canvasExtGeneratedExtensionKey(owner.workspaceId, '', id));
    assertOwnerId(owner);
    return call(() => native.canvasExtGeneratedPackageRoot(dataDir, owner.workspaceId, owner.processId, id));
}

export function generatedExtensionKey(owner: SessionOwner, id: string): string {
    const native = loadNativeCanvasExtensions();
    return call(() => native.canvasExtGeneratedExtensionKey(owner.workspaceId, owner.processId, id));
}

/** Validate every existing ancestor: managed paths must never traverse application-created symlinks. */
export function assertManagedPath(dataDir: string, target: string): void {
    const native = loadNativeCanvasExtensions();
    call(() => native.canvasExtAssertManagedPath(dataDir, target));
}

export function removeManagedPath(dataDir: string, target: string): void {
    const native = loadNativeCanvasExtensions();
    call(() => native.canvasExtRemoveManagedPath(dataDir, target));
}

export function readGeneratedPackage(dataDir: string, owner: SessionOwner, id: string): GeneratedPackage | undefined {
    assertOwnerId(owner);
    const native = loadNativeCanvasExtensions();
    const text = call(() => native.canvasExtReadGeneratedPackage(dataDir, owner.workspaceId, owner.processId, id));
    return text === null || text === undefined ? undefined : JSON.parse(text) as GeneratedPackage;
}

export function listGeneratedPackages(dataDir: string, owner: SessionOwner): GeneratedPackage[] {
    assertOwnerId(owner);
    const native = loadNativeCanvasExtensions();
    return JSON.parse(call(() => native.canvasExtListGeneratedPackages(dataDir, owner.workspaceId, owner.processId))) as GeneratedPackage[];
}

export function writeGeneratedPublication(dataDir: string, owner: SessionOwner, publication: GeneratedPublication): void {
    assertOwnerId(owner);
    const native = loadNativeCanvasExtensions();
    const { id, revision, contentHash, cwd, assets, status } = publication;
    call(() => native.canvasExtWriteGeneratedPublication(
        dataDir, owner.workspaceId, owner.processId, JSON.stringify({ id, revision, contentHash, cwd, assets, status }),
    ));
}

/** Read a file whose lexical and resolved paths both lie inside one read root, up to `limit` bytes. */
export function readSource(source: string, roots: string[], limit: number): Buffer {
    const native = loadNativeCanvasExtensions();
    return call(() => native.canvasExtReadSource(typeof source === 'string' ? source : null, roots, limit));
}

/** Copy the source and assets into a new revision of package `id` (not yet published). */
export function stageGeneratedPackage(dataDir: string, owner: SessionOwner, context: { cwd: string; roots: string[] },
    args: { sourcePath: string; assets?: GeneratedAsset[] }, id: string = randomUUID()): GeneratedPackage {
    assertOwnerId(owner);
    const native = loadNativeCanvasExtensions();
    const text = call(() => native.canvasExtStageGeneratedPackage(
        dataDir, owner.workspaceId, owner.processId, context.cwd, context.roots,
        JSON.stringify({ sourcePath: args.sourcePath, assets: args.assets }), id, randomUUID(),
    ));
    return JSON.parse(text) as GeneratedPackage;
}

// ============================================================================
// MCP server list
// ============================================================================

/**
 * `session.mcp.list` for a workspace's resolved MCP servers (`[name,
 * definition source]` in resolution order) and its `enabledMcpServers`.
 * CoC holds no live MCP connections for a conversation, so an enabled server
 * is `pending`, never `connected`. Only names, status and source leave.
 */
export function canvasMcpServerList(
    servers: { name: string; source: string }[], enabled: readonly string[] | null | undefined,
): CanvasMcpServerList {
    const native = loadNativeCanvasExtensions();
    return {
        servers: native.canvasMcpServerStatuses(servers.map(({ name, source }) => ({ name, source })), enabled ? [...enabled] : undefined)
            .map(({ name, status, source }) => ({
                name, status: status as 'pending' | 'disabled', source: source as 'user' | 'workspace',
            })),
    };
}
