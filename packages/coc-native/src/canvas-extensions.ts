/**
 * Canvas-extension storage and planning, in Rust
 * (`rust/core/src/canvas_extensions/`): where an owner's session state and
 * generated packages live, the extension folder scan, saved instance checks
 * and lookup, generated package staging, publishing, replacing, recovering
 * and deleting packages with their records, the managed-path guard, and the
 * `session.mcp.list` mapping. coc keeps the registry of running hosts and
 * the owner operation queue, and runs the extension during a publication.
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
import type { CanvasRecordStore, CanvasStoreDescriptor } from './canvas-store';
import type * as Bindings from './native-bindings';

/** The exact addon slice this module requires. */
export interface NativeCanvasExtensionsAddon {
    canvasExtSessionWorkspacePath: typeof Bindings.canvasExtSessionWorkspacePath;
    canvasExtListSessionOwners: typeof Bindings.canvasExtListSessionOwners;
    canvasExtDiscoverDirectory: typeof Bindings.canvasExtDiscoverDirectory;
    canvasExtCheckInstance: typeof Bindings.canvasExtCheckInstance;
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
    canvasExtListInstances: typeof Bindings.canvasExtListInstances;
    canvasExtResolveInstance: typeof Bindings.canvasExtResolveInstance;
    canvasExtDeleteGeneratedRecords: typeof Bindings.canvasExtDeleteGeneratedRecords;
    canvasExtReconcilePublications: typeof Bindings.canvasExtReconcilePublications;
    canvasExtBeginDeletion: typeof Bindings.canvasExtBeginDeletion;
    canvasExtFinishDeletion: typeof Bindings.canvasExtFinishDeletion;
    canvasExtConfirmPackage: typeof Bindings.canvasExtConfirmPackage;
    NativeCanvasPublication: typeof Bindings.NativeCanvasPublication;
}

const EXPORTS = [
    'canvasExtSessionWorkspacePath', 'canvasExtListSessionOwners', 'canvasExtDiscoverDirectory', 'canvasExtCheckInstance',
    'canvasExtGeneratedOwnerRoot', 'canvasExtGeneratedPackageRoot',
    'canvasExtGeneratedExtensionKey', 'canvasExtAssertManagedPath', 'canvasExtRemoveManagedPath',
    'canvasExtReadGeneratedPackage', 'canvasExtListGeneratedPackages', 'canvasExtWriteGeneratedPublication',
    'canvasExtReadSource', 'canvasExtStageGeneratedPackage', 'canvasMcpServerStatuses',
    'canvasExtListInstances', 'canvasExtResolveInstance', 'canvasExtDeleteGeneratedRecords', 'canvasExtReconcilePublications',
    'canvasExtBeginDeletion', 'canvasExtFinishDeletion', 'canvasExtConfirmPackage', 'NativeCanvasPublication',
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
            // A tool answers with `data`; everything else reads the message.
            if (match[2] === 'REVISION_CONFLICT') {
                throw Object.assign(new Error(match[3]), {
                    data: { code: 'revision-conflict', message: 'Read the canvas and retry with its current revision' },
                });
            }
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

/** A call on a canvas store's native half. */
function onStore<D extends CanvasStoreDescriptor, T>(store: RecordStore<D>, fn: (native: Bindings.NativeCanvasStore) => T): T {
    return call(() => store.callNative(fn));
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

/** A canvas store and the record its reads return. */
type RecordStore<D extends CanvasStoreDescriptor> = CanvasRecordStore<D, unknown, string>;
type StoredRecord<D extends CanvasStoreDescriptor> = D & { content: string };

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

/** Every saved instance of a conversation, newest first. */
export function listCanvasExtensionInstances<D extends CanvasStoreDescriptor>(
    store: RecordStore<D>, owner: SessionOwner,
): CanvasExtensionRecord<StoredRecord<D>>[] {
    const native = loadNativeCanvasExtensions();
    return JSON.parse(onStore(store, inner => native.canvasExtListInstances(inner, owner.workspaceId, owner.processId)));
}

/**
 * The saved instance an open request means: the named one, else the
 * conversation's instance of that canvas (an open one first, then the most
 * recently updated). Throws when `instanceId` belongs to another canvas.
 */
export function resolveCanvasExtensionInstance<D extends CanvasStoreDescriptor>(
    store: RecordStore<D>, owner: SessionOwner, extensionKey: string, canvasId: string, instanceId?: string,
): CanvasExtensionRecord<StoredRecord<D>> | undefined {
    const native = loadNativeCanvasExtensions();
    const text = onStore(store, inner =>
        native.canvasExtResolveInstance(inner, owner.workspaceId, owner.processId, extensionKey, canvasId, instanceId));
    return text ? JSON.parse(text) : undefined;
}

/** Registry hydration restores open instances only, scoped to the exact conversation. */
export function loadCanvasExtensionInstances<D extends CanvasStoreDescriptor>(
    store: RecordStore<D>, owner: SessionOwner, extensionKey: string,
): CanvasInstanceRequest[] {
    return listCanvasExtensionInstances(store, owner)
        .filter(({ instance }) => instance.extensionKey === extensionKey && !instance.closed)
        .map(({ instance: { canvasId, instanceId, input } }) => ({ canvasId, instanceId, ...(input ? { input } : {}) }));
}

/** Conversation deletion removes generated identities even if their package cleanup previously failed. */
export function deleteGeneratedCanvasRecords<D extends CanvasStoreDescriptor>(store: RecordStore<D>, owner: SessionOwner): string[] {
    const native = loadNativeCanvasExtensions();
    return onStore(store, inner => native.canvasExtDeleteGeneratedRecords(inner, owner.workspaceId, owner.processId));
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
// Publications
// ============================================================================

/** What to run between staging a candidate package and committing it. */
export interface CanvasPublicationPlan {
    candidate: GeneratedPackage;
    /** The committed package being replaced. */
    previous?: GeneratedPackage;
    declaredCanvasId: string;
    /** Every canvas the candidate has to declare. */
    requiredCanvasIds: string[];
    /** The instances to open on the candidate, the published one first. */
    openings: { request: CanvasInstanceRequest; title?: string }[];
}

/** The records written, and why the cleanup after them stopped. */
export interface CanvasPublicationWrites<R> {
    canvases: R[];
    cleanupError?: string;
}

/**
 * One staged and journalled candidate. The caller holds the owner's operation
 * queue, runs the plan, then commits or rolls back.
 */
export class CanvasPublication<D extends CanvasStoreDescriptor = CanvasStoreDescriptor> {
    readonly plan: CanvasPublicationPlan;

    private constructor(private readonly store: RecordStore<D>, private readonly native: Bindings.NativeCanvasPublication) {
        const { candidate, previous, declaredCanvasId, requiredCanvasIds, openings } = native.plan();
        this.plan = {
            candidate: JSON.parse(candidate), ...(previous ? { previous: JSON.parse(previous) } : {}), declaredCanvasId, requiredCanvasIds,
            openings: openings.map(({ canvasId, instanceId, input, title }) => ({
                request: { canvasId, instanceId, ...(input ? { input: JSON.parse(input) } : {}) }, title,
            })),
        };
    }

    /** Check the `extension_canvas` arguments, recover the owner's packages, then stage and journal the candidate. */
    static begin<D extends CanvasStoreDescriptor>(
        store: RecordStore<D>, owner: SessionOwner, context: { cwd: string; roots: string[] }, args: unknown,
    ): CanvasPublication<D> {
        assertOwnerId(owner);
        const { NativeCanvasPublication } = loadNativeCanvasExtensions();
        return new CanvasPublication(store, onStore(store, inner => NativeCanvasPublication.begin(
            inner, owner.workspaceId, owner.processId, context.cwd, context.roots, JSON.stringify(args ?? null),
        )));
    }

    /** Save the opened instances, `titles` in plan order, and commit. The published record comes first. */
    commit(titles: string[]): CanvasPublicationWrites<StoredRecord<D>> {
        return this.writes(() => this.native.commit(titles));
    }

    /**
     * Remove the candidate and go back to the committed package.
     * `retired`: its extension was already stopped, so its canvases need a
     * reload. `active`: the owner still allows the publication. `refresh`:
     * and its caller has not cancelled it.
     */
    rollback(state: { retired: boolean; active: boolean; refresh: boolean }): CanvasPublicationWrites<StoredRecord<D>> {
        return this.writes(() => this.native.rollback(state.retired, state.active, state.refresh));
    }

    private writes(fn: () => Bindings.CanvasPublicationWrites): CanvasPublicationWrites<StoredRecord<D>> {
        const { canvases, cleanupError } = onStore(this.store, fn);
        return { canvases: canvases.map(text => JSON.parse(text)), ...(cleanupError ? { cleanupError } : {}) };
    }
}

/** Undo or finish what a stopped server left behind. Never starts extension code. */
export function reconcileCanvasPublications<D extends CanvasStoreDescriptor>(store: RecordStore<D>, owner: SessionOwner): void {
    assertOwnerId(owner);
    const native = loadNativeCanvasExtensions();
    onStore(store, inner => native.canvasExtReconcilePublications(inner, owner.workspaceId, owner.processId));
}

/** Mark a generated package as being deleted, so a crash finishes the job at the next start. */
export function beginGeneratedPackageDeletion<D extends CanvasStoreDescriptor>(
    store: RecordStore<D>, owner: SessionOwner, extensionKey: string,
): GeneratedPackage {
    assertOwnerId(owner);
    const native = loadNativeCanvasExtensions();
    return JSON.parse(onStore(store, inner => native.canvasExtBeginDeletion(inner, owner.workspaceId, owner.processId, extensionKey)));
}

/** Remove a marked package, its state and its records once its extension has stopped. Returns the records. */
export function finishGeneratedPackageDeletion<D extends CanvasStoreDescriptor>(
    store: RecordStore<D>, owner: SessionOwner, id: string,
): StoredRecord<D>[] {
    const native = loadNativeCanvasExtensions();
    return onStore(store, inner => native.canvasExtFinishDeletion(inner, owner.workspaceId, owner.processId, id))
        .map(text => JSON.parse(text));
}

/** A successful open or reload clears a generated package's failed replacement. */
export function confirmGeneratedPackage<D extends CanvasStoreDescriptor>(
    store: RecordStore<D>, owner: SessionOwner, extensionKey: string,
): void {
    assertOwnerId(owner);
    const native = loadNativeCanvasExtensions();
    onStore(store, inner => native.canvasExtConfirmPackage(inner, owner.workspaceId, owner.processId, extensionKey));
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
