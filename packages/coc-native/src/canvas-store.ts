/**
 * Canvas and artifact persistence, in Rust (`rust/core/src/canvas/`): the
 * record store (descriptors, content, version snapshots, comments, the legacy
 * `canvases/` → `artifacts/` move, per-record cross-process locks and staged
 * commits), record id and canvas file path rules, Excalidraw scene
 * normalization and Kusto state parsing. Was coc's `server/canvas/`
 * repositories, write queue, atomic writes, layout, `excalidraw-scene`,
 * `kusto-state` and `canvas-file-sandbox`.
 *
 * Records cross as JSON text so their key order survives. Thrown errors keep
 * the TypeScript's class, message and Node `code`. Files the store skipped
 * as unreadable are handed to `onCorruption` after each call (coc logs them).
 * There is no JavaScript fallback.
 *
 * Pinned by `rust/core/tests/fixtures/canvas_store/golden.json`, recorded from
 * the pre-port TypeScript.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { MAX_KUSTO_ROWS } from './generated-reference-types';

/** The exact addon slice the canvas store requires. */
export interface NativeCanvasStoreAddon {
    NativeCanvasStore: typeof Bindings.NativeCanvasStore;
    isValidCanvasId: typeof Bindings.isValidCanvasId;
    normalizeCanvasLanguage: typeof Bindings.normalizeCanvasLanguage;
    generateCanvasId: typeof Bindings.generateCanvasId;
    hasEncodedPathEscape: typeof Bindings.hasEncodedPathEscape;
    isSafeCanvasFilePath: typeof Bindings.isSafeCanvasFilePath;
    normaliseExcalidrawScene: typeof Bindings.normaliseExcalidrawScene;
    parseKustoState: typeof Bindings.parseKustoState;
    createEmptyKustoState: typeof Bindings.createEmptyKustoState;
    readCanvasVersionMeta: typeof Bindings.readCanvasVersionMeta;
    artifactsFolderSettings: typeof Bindings.artifactsFolderSettings;
    moveArtifactsFolder: typeof Bindings.moveArtifactsFolder;
    cancelArtifactsMove: typeof Bindings.cancelArtifactsMove;
    followProjectArtifacts: typeof Bindings.followProjectArtifacts;
    deleteWorkspaceArtifacts: typeof Bindings.deleteWorkspaceArtifacts;
}

const EXPORTS = [
    'NativeCanvasStore', 'isValidCanvasId', 'normalizeCanvasLanguage', 'generateCanvasId', 'hasEncodedPathEscape',
    'isSafeCanvasFilePath', 'normaliseExcalidrawScene', 'parseKustoState', 'createEmptyKustoState',
    'readCanvasVersionMeta', 'artifactsFolderSettings', 'moveArtifactsFolder', 'cancelArtifactsMove',
    'followProjectArtifacts', 'deleteWorkspaceArtifacts',
] as const;

let cached: NativeCanvasStoreAddon | undefined;

/** Throws {@link NativeAddonLoadError} for a missing, unloadable or capability-stale binary. */
export function loadNativeCanvasStore(): NativeCanvasStoreAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && EXPORTS.every(name => typeof addon[name] === 'function')) {
        cached = addon as unknown as NativeCanvasStoreAddon;
        return cached;
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the canvas store capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

const ERROR_CLASSES: Record<string, ErrorConstructor> = { Error, TypeError, SyntaxError, RangeError };

/** The error the TypeScript threw, from the `[canvas:<Class>:<code>] ` prefix. */
function rethrow(error: unknown): never {
    if (error instanceof Error) {
        const match = /^\[canvas:([A-Za-z]+)(?::([A-Z0-9_]+))?\] ([\s\S]*)$/.exec(error.message);
        if (match) {
            const rebuilt = new (ERROR_CLASSES[match[1]] ?? Error)(match[3]);
            if (match[2]) Object.defineProperty(rebuilt, 'code', { value: match[2], enumerable: true, writable: true, configurable: true });
            throw rebuilt;
        }
    }
    throw error;
}

// ============================================================================
// Shapes (coc narrows `type`, `editor` and the comment shape)
// ============================================================================

/** Record types and the static ones stored as Artifacts. */
export const CANVAS_TYPES = ['markdown', 'code', 'excalidraw', 'html', 'image', 'kusto', 'copilot-extension'] as const;
export const ARTIFACT_CANVAS_TYPES = ['markdown', 'code', 'excalidraw', 'html', 'image'] as const;

/** Accepted image types of image artifacts (base64 content). */
export const IMAGE_ARTIFACT_MIME_TYPES: Readonly<Record<string, string>> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
};

/** Largest file `save_artifact_file` accepts, before base64 encoding. */
export const MAX_ARTIFACT_FILE_BYTES = 10 * 1024 * 1024;
/** Version snapshots kept per record, and per image record. */
export const MAX_CANVAS_VERSIONS = 50;
export const MAX_IMAGE_VERSIONS = 10;

export interface CanvasStoreDescriptor {
    id: string;
    workspaceId: string;
    title: string;
    type: string;
    language?: string;
    mimeType?: string;
    purpose?: string;
    revision: number;
    createdAt: string;
    updatedAt: string;
    seq?: number;
    processId?: string;
    lastEditor: string;
}

export interface CanvasStoreVersionMeta<E extends string = string> {
    revision: number;
    title: string;
    editor: E;
    updatedAt: string;
}

export interface CanvasStoreVersion<E extends string = string> extends CanvasStoreVersionMeta<E> {
    content: string;
}

export interface CanvasStoreCreateInput {
    id?: string;
    workspaceId: string;
    title: string;
    content: string;
    type?: string;
    language?: string;
    mimeType?: string;
    purpose?: string;
    processId?: string;
    editor?: string;
}

export interface CanvasStoreUpdateInput {
    content?: string;
    edits?: Array<{ oldText: string; newText: string }>;
    expectedRevision?: number;
    title?: string;
    editor: string;
}

export type CanvasStoreUpdateResult<R> =
    | { ok: true; canvas: R }
    | { ok: false; reason: 'not-found' }
    | { ok: false; reason: 'revision-conflict'; currentRevision: number }
    | { ok: false; reason: 'edit-mismatch'; error: string };

export type CanvasSaveInput = Omit<CanvasStoreUpdateInput, 'editor'>;

export type CanvasSaveOutcome<R> =
    | { kind: 'ok'; canvas: R }
    | { kind: 'not-found' }
    | { kind: 'revision-conflict'; currentRevision: number; canvas: R | null }
    | { kind: 'invalid'; error: string };

export type AddCanvasCommentResult<C> =
    | { ok: true; comment: C }
    | { ok: false; reason: 'not-found' }
    | { ok: false; reason: 'invalid'; error: string };

/** One file the store skipped as unreadable (never content or a path). */
export interface CanvasCorruptionReport {
    workspaceId: string;
    canvasId?: string;
    /** Which file: `descriptor`, `artifact`, `version`, `comments`, ... */
    role: string;
    /** Bare file name, e.g. `canvas.json` or `12.json`. */
    file?: string;
    errorClass: string;
    errorCode?: string;
}

export interface CanvasRecordStoreOptions {
    /** Called with every file a call skipped, after the call. Must not throw. */
    onCorruption?: (report: CanvasCorruptionReport) => void;
}

/**
 * Every canvas and artifact record under one data directory. Static types
 * live under `repos/<ws>/artifacts/`, Kusto and extension records under
 * `repos/<ws>/canvases/`; callers address a record by id alone.
 */
export class CanvasRecordStore<
    D extends CanvasStoreDescriptor = CanvasStoreDescriptor,
    C = Record<string, unknown>,
    E extends string = string,
> {
    private readonly native: Bindings.NativeCanvasStore;
    private readonly onCorruption?: (report: CanvasCorruptionReport) => void;

    constructor(dataDir: string, options: CanvasRecordStoreOptions = {}) {
        this.native = new (loadNativeCanvasStore().NativeCanvasStore)(dataDir);
        this.onCorruption = options.onCorruption;
    }

    private flush(): void {
        const reports = this.native.takeCorruptionReports();
        if (!this.onCorruption) return;
        for (const r of reports) {
            this.onCorruption({
                workspaceId: r.workspaceId,
                ...(r.canvasId ? { canvasId: r.canvasId } : {}),
                role: r.role,
                ...(r.file ? { file: r.file } : {}),
                errorClass: r.errorClass,
                ...(r.errorCode ? { errorCode: r.errorCode } : {}),
            });
        }
    }

    private call<T>(fn: () => T): T {
        return this.callNative(fn);
    }

    /** Run `fn` on the native store: its errors rebuilt, its corruption reports flushed. For coc-native's own modules. */
    callNative<T>(fn: (native: Bindings.NativeCanvasStore) => T): T {
        try {
            return fn(this.native);
        } catch (error) {
            rethrow(error);
        } finally {
            this.flush();
        }
    }

    createCanvas(input: CanvasStoreCreateInput): D & { content: string } {
        return this.call(() => JSON.parse(this.native.createCanvas(JSON.stringify(input), new Date().toISOString())));
    }

    /** Raw-type retirement under the writer lock; failures are retried on every read. */
    retireUnsupportedCanvas(workspaceId: string, canvasId: string): void {
        this.call(() => this.native.retireUnsupportedCanvas(workspaceId, canvasId));
    }

    getCanvas(workspaceId: string, canvasId: string): (D & { content: string }) | null {
        return this.call(() => {
            const text = this.native.getCanvas(workspaceId, canvasId);
            return text === null || text === undefined ? null : JSON.parse(text);
        });
    }

    /** Canvas and artifact descriptors (no content), newest first. */
    listCanvases(workspaceId: string, filter?: { processId?: string }): D[] {
        return this.call(() => JSON.parse(this.native.listCanvases(workspaceId, filter?.processId || undefined)));
    }

    /** Artifact descriptors off the event loop, without the legacy-layout repairs. */
    async listArtifactsAsync(workspaceId: string, filter?: { processId?: string }): Promise<D[]> {
        try {
            return JSON.parse(await this.native.listArtifactsAsync(workspaceId, filter?.processId || undefined));
        } catch (error) {
            rethrow(error);
        } finally {
            this.flush();
        }
    }

    /** Artifact descriptors only (static types), newest first. */
    listArtifacts(workspaceId: string, filter?: { processId?: string }): D[] {
        return this.call(() => JSON.parse(this.native.listArtifacts(workspaceId, filter?.processId || undefined)));
    }

    /** The workspaces holding a record with this id. */
    findWorkspaceIds(canvasId: string): string[] {
        return this.call(() => this.native.findWorkspaceIds(canvasId));
    }

    /** Move every record the given chats own to another workspace; how many moved. */
    moveProcessRecords(fromWorkspaceId: string, toWorkspaceId: string, processIds: ReadonlySet<string>): number {
        return this.call(() => this.native.moveProcessRecords(fromWorkspaceId, toWorkspaceId, [...processIds]));
    }

    /** Remove a record with its versions, comments and files. */
    deleteCanvas(workspaceId: string, canvasId: string): void {
        this.call(() => this.native.deleteCanvas(workspaceId, canvasId));
    }

    /** Revision-checked update; the check and the write share one lock. */
    updateCanvas(workspaceId: string, canvasId: string, input: CanvasStoreUpdateInput): CanvasStoreUpdateResult<D & { content: string }> {
        return this.call(() => JSON.parse(this.native.updateCanvas(workspaceId, canvasId, JSON.stringify(input), new Date().toISOString())));
    }

    /** A revision-checked user save. Extension canvases are read-only and an image can only be renamed. */
    saveCanvas(workspaceId: string, canvasId: string, input: CanvasSaveInput): CanvasSaveOutcome<D & { content: string }> {
        return this.call(() => JSON.parse(this.native.saveCanvas(workspaceId, canvasId, JSON.stringify(input), new Date().toISOString())));
    }

    /** Version snapshot metadata (no content), newest first. */
    listVersions(workspaceId: string, canvasId: string): CanvasStoreVersionMeta<E>[] {
        return this.call(() => JSON.parse(this.native.listVersions(workspaceId, canvasId)));
    }

    /** One full version snapshot, or null. */
    getVersion(workspaceId: string, canvasId: string, revision: number): CanvasStoreVersion<E> | null {
        return this.call(() => {
            const text = this.native.getVersion(workspaceId, canvasId, revision);
            return text === null || text === undefined ? null : JSON.parse(text);
        });
    }

    /** Comments on a record, or null when the record does not exist. */
    readComments(workspaceId: string, canvasId: string): C[] | null {
        return this.call(() => {
            const text = this.native.readComments(workspaceId, canvasId);
            return text === null || text === undefined ? null : JSON.parse(text);
        });
    }

    /**
     * Read, change and write a record's comments under the record's lock.
     * `change` returns null for "no change". False when the record does not exist.
     */
    updateComments(workspaceId: string, canvasId: string, change: (comments: C[]) => C[] | null): boolean {
        return this.call(() => this.native.updateComments(workspaceId, canvasId, (text: string) => {
            const next = change(JSON.parse(text));
            return next ? JSON.stringify(next) : null;
        }));
    }

    /** Add an open comment from `{ selectedText?, comment }`; an empty `selectedText` is about the whole record. */
    addComment(workspaceId: string, canvasId: string, body: { selectedText?: unknown; comment?: unknown }): AddCanvasCommentResult<C> {
        const { selectedText, comment } = body;
        const result = this.call(() => this.native.addComment(
            workspaceId, canvasId, JSON.stringify({ selectedText, comment }), new Date().toISOString(),
        ));
        if (result.comment) return { ok: true, comment: JSON.parse(result.comment) };
        return result.notFound ? { ok: false, reason: 'not-found' } : { ok: false, reason: 'invalid', error: result.error! };
    }

    /** True while this store is inside a record's critical section (tests). */
    isHeld(workspaceId: string, canvasId: string): boolean {
        return this.native.isHeld(workspaceId, canvasId);
    }
}

// ============================================================================
// A project's artifacts folder (`rust/core/src/canvas/{location,folder_moves}.rs`)
// ============================================================================

const hasCode = (error: unknown, code: string): error is Error => error instanceof Error && (error as NodeJS.ErrnoException).code === code;

/** Every read and save of a project's artifacts fails with this while their folder is gone. */
export const isArtifactsFolderMissing = (error: unknown): error is Error => hasCode(error, 'ARTIFACTS_FOLDER_MISSING');

/** The folder asked for can't hold the project's artifacts. */
export const isArtifactsMoveRefused = (error: unknown): error is Error => hasCode(error, 'ARTIFACTS_MOVE_REFUSED');

export interface ArtifactsFolderSettings {
    /** Empty = the default, inside the data folder. */
    folder: string;
    defaultFolder: string;
    /** Why the folder can't be used now; empty when it can. */
    missing: string;
    artifacts: number;
    bytes: number;
    move?: { folder: string; copiedFiles: number; totalFiles: number; running: boolean; error: string };
}

/** Where a project's artifacts are; `sandboxes` are the workspaces of its threads on this server. */
export async function artifactsFolderSettings(dataDir: string, projectId: string, sandboxes: string[]): Promise<ArtifactsFolderSettings> {
    return JSON.parse(await loadNativeCanvasStore().artifactsFolderSettings(dataDir, projectId, sandboxes).catch(rethrow));
}

/** Starts moving a project's artifacts (empty `folder` = the default) and answers the settings; the move goes on in the background. */
export async function moveArtifactsFolder(dataDir: string, projectId: string, sandboxes: string[], folder: string, leaveMissing: boolean): Promise<ArtifactsFolderSettings> {
    return JSON.parse(await loadNativeCanvasStore().moveArtifactsFolder(dataDir, projectId, sandboxes, folder, leaveMissing).catch(rethrow));
}

/** Stops the project's running move; its artifacts stay where they were. */
export function cancelArtifactsMove(dataDir: string, projectId: string): void {
    loadNativeCanvasStore().cancelArtifactsMove(dataDir, projectId);
}

/** From now on the workspace saves its artifacts in the project's folder. Call it before the workspace's first save. */
export function followProjectArtifacts(dataDir: string, workspaceId: string, projectId: string): void {
    try {
        loadNativeCanvasStore().followProjectArtifacts(dataDir, workspaceId, projectId);
    } catch (error) {
        rethrow(error);
    }
}

/** Delete the artifacts of a workspace that is being deleted, wherever its project keeps them. */
export function deleteWorkspaceArtifacts(dataDir: string, workspaceId: string): void {
    try {
        loadNativeCanvasStore().deleteWorkspaceArtifacts(dataDir, workspaceId);
    } catch (error) {
        rethrow(error);
    }
}

// ============================================================================
// Rules and transforms
// ============================================================================

/** `^[a-z0-9][a-z0-9-]{0,127}$` and no `..`. */
export function isValidCanvasId(id: unknown): id is string {
    return typeof id === 'string' && loadNativeCanvasStore().isValidCanvasId(id);
}

/** A language hint trimmed and lowercased; undefined when missing or unusable. */
export function normalizeCanvasLanguage(raw: string | undefined): string | undefined {
    if (typeof raw !== 'string') return undefined;
    return loadNativeCanvasStore().normalizeCanvasLanguage(raw) ?? undefined;
}

/** A filesystem-safe record id from a title plus a random suffix. */
export function generateCanvasId(title: string): string {
    return loadNativeCanvasStore().generateCanvasId(title);
}

/** True when a still-percent-encoded path holds an escape that decodes into a traversal character. */
export function hasEncodedPathEscape(rawPath: string): boolean {
    return loadNativeCanvasStore().hasEncodedPathEscape(rawPath);
}

/** Shape check of a decoded canvas-relative file path. */
export function isSafeCanvasFilePath(relativePath: unknown): relativePath is string {
    return typeof relativePath === 'string' && loadNativeCanvasStore().isSafeCanvasFilePath(relativePath);
}

/** A snapshot's metadata read from the head of the file. Throws like `JSON.parse`. */
export function readVersionMeta(file: string): CanvasStoreVersionMeta {
    try {
        return JSON.parse(loadNativeCanvasStore().readCanvasVersionMeta(file));
    } catch (error) {
        rethrow(error);
    }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface ExcalidrawScene { elements: any[]; appState: Record<string, any>; files?: Record<string, any>; [key: string]: any }

export type NormaliseSceneResult =
    | { ok: true; scene: ExcalidrawScene; content: string }
    | { ok: false; error: string };

/**
 * Validate and normalise an Excalidraw scene (JSON text, or a parsed value)
 * for persistence: skeleton elements get Excalidraw's bookkeeping and default
 * style fields; `content` is the pretty-printed scene to store.
 */
export function normaliseExcalidrawScene(raw: unknown): NormaliseSceneResult {
    const isText = typeof raw === 'string';
    const text = isText ? raw : (JSON.stringify(raw) ?? 'null');
    const result = loadNativeCanvasStore().normaliseExcalidrawScene(text, isText);
    if (!result.ok || result.content === undefined || result.content === null) return { ok: false, error: result.error ?? '' };
    return { ok: true, scene: JSON.parse(result.content), content: result.content };
}

/** A Kusto canvas's stored state (the shape coc-shared's `KustoCanvasState` names). */
export interface KustoStateShape {
    query: string;
    clusterUrl: string;
    database: string;
    columns: Array<{ name: string; type: string }>;
    rows: unknown[][];
    truncated: boolean;
    chartConfig?: unknown;
    lastRun?: unknown;
}

/**
 * Complete skeleton elements (non-object entries are dropped); the element
 * half of {@link normaliseExcalidrawScene}.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function normaliseSceneElements(elements: any[]): any[] {
    const result = normaliseExcalidrawScene({ elements: Array.isArray(elements) ? elements : [] });
    return result.ok ? result.scene.elements : [];
}

/** A blank Kusto state; cluster/database optionally pre-filled. */
export function createEmptyKustoState<S extends KustoStateShape = KustoStateShape>(
    seed?: Partial<Pick<S, 'query' | 'clusterUrl' | 'database' | 'chartConfig'>>,
): S {
    return JSON.parse(loadNativeCanvasStore().createEmptyKustoState(seed === undefined ? undefined : JSON.stringify(seed)));
}

/** Parse stored Kusto content, falling back to an empty state and re-applying the row cap. Never throws. */
export function parseKustoState<S extends KustoStateShape = KustoStateShape>(content: string | undefined | null): S {
    return JSON.parse(loadNativeCanvasStore().parseKustoState(content ?? undefined));
}

/** The JSON a Kusto canvas stores. */
export function serializeKustoState(state: KustoStateShape): string {
    return JSON.stringify(state, null, 2);
}

/** Cap a result set at `MAX_KUSTO_ROWS`; the caller records the original count. */
export function truncateRows<T>(rows: T[], cap: number = MAX_KUSTO_ROWS): { rows: T[]; truncated: boolean } {
    return rows.length > cap ? { rows: rows.slice(0, cap), truncated: true } : { rows, truncated: false };
}
