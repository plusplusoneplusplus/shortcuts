import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { reportCanvasCorruption, isAbsentError } from './canvas-diagnostics';
import { removeManagedPath, assertManagedPath } from '../canvas-extensions/generated-packages';
import { CanvasLayout, ARTIFACTS_DIR_NAME } from './canvas-layout';
import { CanvasWriteQueue } from './canvas-write-queue';
import { writeFileAtomic } from './canvas-atomic-write';
import { CanvasRecordRepository, compareNewestFirst } from './canvas-record-repository';
import { CanvasCommentRepository } from './canvas-comment-repository';
import {
    CANVAS_TYPES,
    IMAGE_ARTIFACT_MIME_TYPES,
    isArtifactCanvasType,
    isValidCanvasId,
    normalizeCanvasLanguage,
    generateCanvasId,
    type CanvasComment,
    type CanvasCommentStatus,
    type CanvasDescriptor,
    type CanvasEditor,
    type CanvasRecord,
    type CanvasType,
    type CanvasUpdateResult,
    type CanvasVersion,
    type CanvasVersionMeta,
    type CreateCanvasInput,
    type UpdateCanvasInput,
} from './canvas-types';

export {
    ARTIFACT_CANVAS_TYPES,
    isArtifactCanvasType,
    CANVAS_TYPES,
    IMAGE_ARTIFACT_MIME_TYPES,
    MAX_ARTIFACT_FILE_BYTES,
    MAX_CANVAS_VERSIONS,
    MAX_IMAGE_VERSIONS,
    normalizeCanvasLanguage,
    isValidCanvasId,
    generateCanvasId,
} from './canvas-types';
export type {
    CanvasEditor,
    CanvasType,
    CanvasDescriptor,
    CanvasRecord,
    CanvasEdit,
    CreateCanvasInput,
    UpdateCanvasInput,
    CanvasUpdateResult,
    CanvasVersionMeta,
    CanvasVersion,
    CanvasCommentStatus,
    CanvasComment,
} from './canvas-types';
export { hasEncodedPathEscape, isSafeCanvasFilePath } from './canvas-file-sandbox';

// ============================================================================
// Store
// ============================================================================

/** One storage root and the repositories that read and write it. */
interface Shelf {
    layout: CanvasLayout;
    records: CanvasRecordRepository;
    comments: CanvasCommentRepository;
}

function createShelf(layout: CanvasLayout): Shelf {
    return { layout, records: new CanvasRecordRepository(layout), comments: new CanvasCommentRepository(layout) };
}

/**
 * Every canvas record, wherever it is stored. Static types (see
 * `ARTIFACT_CANVAS_TYPES`) are Artifacts and live under `artifacts/`; Kusto and
 * extension records stay under `canvases/`. Callers address a record by id
 * alone: the store finds its root, and moves a static record it still finds
 * under `canvases/` (written before the split) into `artifacts/` the first
 * time it sees it, keeping its id, versions and comments.
 */
export class CanvasStore {
    /**
     * Monotonic counter assigned to each create/update as `CanvasDescriptor.seq`.
     * Breaks `updatedAt` ties in `listCanvases` so the most recently touched
     * canvas sorts first even when several writes share a millisecond timestamp.
     * Per store instance and in-memory only; cross-timestamp ordering still
     * relies on `updatedAt`, so a fresh process (counter reset to 0) keeps older
     * canvases correctly ordered by their persisted timestamps.
     */
    private seqCounter = 0;

    private readonly runtime: Shelf;
    private readonly artifacts: Shelf;
    private readonly queue: CanvasWriteQueue;

    constructor(dataDir: string) {
        this.runtime = createShelf(new CanvasLayout(dataDir));
        this.artifacts = createShelf(new CanvasLayout(dataDir, ARTIFACTS_DIR_NAME));
        this.queue = new CanvasWriteQueue(workspaceId => this.runtime.layout.locksDir(workspaceId));
    }

    private nextSeq(): number {
        return ++this.seqCounter;
    }

    /** The root an existing record lives in; `canvases/` when neither holds it. */
    private shelfOf(workspaceId: string, canvasId: string): Shelf {
        this.moveLegacyArtifact(workspaceId, canvasId);
        return isValidCanvasId(canvasId) && fs.existsSync(this.artifacts.layout.descriptorPath(workspaceId, canvasId))
            ? this.artifacts
            : this.runtime;
    }

    /**
     * Move a static record written under `canvases/` before the split into
     * `artifacts/`. Idempotent and best-effort: a failed or blocked move leaves
     * the record readable where it is and is retried on the next access.
     */
    private moveLegacyArtifact(workspaceId: string, canvasId: string): void {
        if (!isValidCanvasId(canvasId)) return;
        const legacyDescriptor = this.runtime.layout.descriptorPath(workspaceId, canvasId);
        if (!fs.existsSync(legacyDescriptor)) return;
        this.queue.runExclusive(workspaceId, canvasId, () => {
            try {
                const type = JSON.parse(fs.readFileSync(legacyDescriptor, 'utf8'))?.type;
                if (!isArtifactCanvasType(type)) return;
                const target = this.artifacts.layout.canvasDir(workspaceId, canvasId);
                if (fs.existsSync(target)) throw new Error('An artifact with this id already exists');
                fs.mkdirSync(this.artifacts.layout.workspaceRoot(workspaceId), { recursive: true });
                fs.renameSync(this.runtime.layout.canvasDir(workspaceId, canvasId), target);
            } catch (error) {
                reportCanvasCorruption({ workspaceId, canvasId, role: 'artifact-move', error });
            }
        });
    }

    createCanvas(input: CreateCanvasInput): CanvasRecord {
        const id = input.id ?? generateCanvasId(input.title);
        if (!isValidCanvasId(id)) throw new Error('Invalid canvas ID');
        const now = new Date().toISOString();
        const type: CanvasType = input.type && CANVAS_TYPES.includes(input.type) ? input.type : 'markdown';
        const language = type === 'code' ? normalizeCanvasLanguage(input.language) : undefined;
        const mimeType = type === 'image' ? input.mimeType : undefined;
        if (type === 'image' && !Object.values(IMAGE_ARTIFACT_MIME_TYPES).includes(mimeType ?? '')) {
            throw new Error('Unsupported image type');
        }
        const record: CanvasRecord = {
            id,
            workspaceId: input.workspaceId,
            title: input.title,
            type,
            ...(language ? { language } : {}),
            ...(mimeType ? { mimeType } : {}),
            ...(input.purpose && typeof input.purpose === 'string' && input.purpose.trim()
                ? { purpose: input.purpose.trim() }
                : {}),
            revision: 1,
            createdAt: now,
            updatedAt: now,
            seq: this.nextSeq(),
            ...(input.processId ? { processId: input.processId } : {}),
            lastEditor: input.editor ?? 'ai',
            content: input.content,
        };
        this.queue.runExclusive(record.workspaceId, record.id, () => {
            if (this.runtime.records.readDescriptor(record.workspaceId, record.id)
                || this.artifacts.records.readDescriptor(record.workspaceId, record.id)) throw new Error('Canvas already exists');
            (isArtifactCanvasType(type) ? this.artifacts : this.runtime).records.commit(record);
        });
        return record;
    }

    /** Raw-type retirement runs under the writer lock and retries filesystem failures on every read. */
    retireUnsupportedCanvas(workspaceId: string, canvasId: string): void {
        if (!isValidCanvasId(canvasId)) return;
        this.queue.runExclusive(workspaceId, canvasId, () => {
            try {
                const { layout } = this.runtime;
                assertManagedPath(layout.dataDir, layout.descriptorPath(workspaceId, canvasId));
                const descriptor = JSON.parse(fs.readFileSync(layout.descriptorPath(workspaceId, canvasId), 'utf8'));
                if (descriptor?.type === 'extension') {
                    removeManagedPath(layout.dataDir, layout.canvasDir(workspaceId, canvasId));
                }
            } catch (error) {
                if (!isAbsentError(error)) reportCanvasCorruption({ workspaceId, canvasId, role: 'retirement', error });
            }
        });
    }

    getCanvas(workspaceId: string, canvasId: string): CanvasRecord | null {
        this.retireUnsupportedCanvas(workspaceId, canvasId);
        return this.shelfOf(workspaceId, canvasId).records.readRecord(workspaceId, canvasId);
    }

    /** List canvas and artifact descriptors (no content), newest first. */
    listCanvases(workspaceId: string, filter?: { processId?: string }): CanvasDescriptor[] {
        try {
            for (const id of fs.readdirSync(this.runtime.layout.workspaceRoot(workspaceId))) {
                this.retireUnsupportedCanvas(workspaceId, id);
                this.moveLegacyArtifact(workspaceId, id);
            }
        } catch (error) { if (!isAbsentError(error)) reportCanvasCorruption({ workspaceId, role: 'listing', error }); }
        return [
            ...this.runtime.records.listDescriptors(workspaceId, filter),
            ...this.artifacts.records.listDescriptors(workspaceId, filter),
        ].sort(compareNewestFirst);
    }

    /**
     * Artifact descriptors without blocking the event loop. Unlike
     * {@link listArtifacts} it does not run the legacy-layout repairs, which
     * the regular canvas listings still do.
     */
    async listArtifactsAsync(workspaceId: string, filter?: { processId?: string }): Promise<CanvasDescriptor[]> {
        const [runtime, artifacts] = await Promise.all([
            this.runtime.records.listDescriptorsAsync(workspaceId, filter),
            this.artifacts.records.listDescriptorsAsync(workspaceId, filter),
        ]);
        return [...runtime, ...artifacts]
            .filter(descriptor => isArtifactCanvasType(descriptor.type))
            .sort(compareNewestFirst);
    }

    /** List artifact descriptors only (static types), newest first. */
    listArtifacts(workspaceId: string, filter?: { processId?: string }): CanvasDescriptor[] {
        return this.listCanvases(workspaceId, filter).filter(descriptor => isArtifactCanvasType(descriptor.type));
    }

    /**
     * The workspaces holding a record with this id (artifact or canvas), for
     * links that name a record without its workspace. Usually one; record ids
     * carry a random suffix.
     */
    findWorkspaceIds(canvasId: string): string[] {
        if (!isValidCanvasId(canvasId)) return [];
        const reposDir = path.join(this.runtime.layout.dataDir, 'repos');
        let workspaceIds: string[];
        try {
            workspaceIds = fs.readdirSync(reposDir);
        } catch {
            return [];
        }
        return workspaceIds.filter(workspaceId =>
            fs.existsSync(this.artifacts.layout.descriptorPath(workspaceId, canvasId))
            || fs.existsSync(this.runtime.layout.descriptorPath(workspaceId, canvasId)));
    }

    /**
     * Move every record the given chats own from one workspace to another
     * (a chat changing owning workspace). Ids, versions and comments are kept.
     * Returns how many records moved.
     */
    moveProcessRecords(fromWorkspaceId: string, toWorkspaceId: string, processIds: ReadonlySet<string>): number {
        if (processIds.size === 0 || fromWorkspaceId === toWorkspaceId) return 0;
        let moved = 0;
        for (const shelf of [this.runtime, this.artifacts]) {
            for (const descriptor of shelf.records.listDescriptors(fromWorkspaceId)) {
                if (!descriptor.processId || !processIds.has(descriptor.processId)) continue;
                const target = shelf.layout.canvasDir(toWorkspaceId, descriptor.id);
                this.queue.runExclusive(fromWorkspaceId, descriptor.id, () => {
                    if (fs.existsSync(target)) return;
                    fs.mkdirSync(shelf.layout.workspaceRoot(toWorkspaceId), { recursive: true });
                    fs.renameSync(shelf.layout.canvasDir(fromWorkspaceId, descriptor.id), target);
                    writeFileAtomic(shelf.layout.descriptorPath(toWorkspaceId, descriptor.id),
                        JSON.stringify({ ...descriptor, workspaceId: toWorkspaceId }, null, 2));
                    moved++;
                });
            }
        }
        return moved;
    }

    /** Internal lifecycle removal, including all versions, comments and files. */
    deleteCanvas(workspaceId: string, canvasId: string): void {
        if (!isValidCanvasId(canvasId)) throw new Error('Invalid canvas ID');
        const { layout } = this.shelfOf(workspaceId, canvasId);
        this.queue.runExclusive(workspaceId, canvasId, () => {
            removeManagedPath(layout.dataDir, layout.canvasDir(workspaceId, canvasId));
        });
    }

    /**
     * Apply an update to a canvas.
     *
     * The revision check and the write happen inside one per-canvas critical
     * section, so a stale `expectedRevision` cannot slip through a window
     * between the two: of two writers holding the same expected revision,
     * exactly one commits and the other gets `revision-conflict` with the
     * revision the winner just wrote.
     */
    updateCanvas(workspaceId: string, canvasId: string, input: UpdateCanvasInput): CanvasUpdateResult {
        if (!isValidCanvasId(canvasId)) return { ok: false, reason: 'not-found' };
        const { records } = this.shelfOf(workspaceId, canvasId);
        return this.queue.runExclusive(workspaceId, canvasId, (): CanvasUpdateResult => {
            const existing = records.readRecord(workspaceId, canvasId);
            if (!existing) {
                return { ok: false, reason: 'not-found' };
            }

            if (input.expectedRevision !== undefined && input.expectedRevision !== existing.revision) {
                return { ok: false, reason: 'revision-conflict', currentRevision: existing.revision };
            }

            let content = existing.content;
            if (input.edits && input.edits.length > 0) {
                for (const edit of input.edits) {
                    if (typeof edit?.oldText !== 'string' || typeof edit?.newText !== 'string' || edit.oldText.length === 0) {
                        return { ok: false, reason: 'edit-mismatch', error: 'Each edit needs a non-empty oldText and a newText string' };
                    }
                    const first = content.indexOf(edit.oldText);
                    if (first === -1) {
                        return { ok: false, reason: 'edit-mismatch', error: `oldText not found in canvas: ${preview(edit.oldText)}` };
                    }
                    if (content.indexOf(edit.oldText, first + 1) !== -1) {
                        return { ok: false, reason: 'edit-mismatch', error: `oldText matches more than once — include more surrounding context: ${preview(edit.oldText)}` };
                    }
                    content = content.slice(0, first) + edit.newText + content.slice(first + edit.oldText.length);
                }
            } else if (input.content !== undefined) {
                content = input.content;
            } else if (input.title === undefined) {
                return { ok: false, reason: 'edit-mismatch', error: 'Provide edits, content, or a title to update' };
            }

            const updated: CanvasRecord = {
                ...existing,
                title: input.title ?? existing.title,
                content,
                revision: existing.revision + 1,
                updatedAt: new Date().toISOString(),
                seq: this.nextSeq(),
                lastEditor: input.editor,
            };
            records.commit(updated);
            return { ok: true, canvas: updated };
        });
    }

    // ------------------------------------------------------------------
    // Version snapshots
    // ------------------------------------------------------------------

    /** List version snapshot metadata (no content), newest first. */
    listVersions(workspaceId: string, canvasId: string): CanvasVersionMeta[] {
        if (this.getCanvas(workspaceId, canvasId)?.type === 'copilot-extension') return [];
        return this.shelfOf(workspaceId, canvasId).records.listVersions(workspaceId, canvasId);
    }

    /** Read one full version snapshot, or null when it does not exist. */
    getVersion(workspaceId: string, canvasId: string, revision: number): CanvasVersion | null {
        if (this.getCanvas(workspaceId, canvasId)?.type === 'copilot-extension') return null;
        return this.shelfOf(workspaceId, canvasId).records.getVersion(workspaceId, canvasId, revision);
    }

    // ------------------------------------------------------------------

    // ------------------------------------------------------------------
    // Comments
    // ------------------------------------------------------------------

    /** Comments on a record, or null when the record does not exist. */
    readComments(workspaceId: string, canvasId: string): CanvasComment[] | null {
        if (!isValidCanvasId(canvasId)) return null;
        const shelf = this.shelfOf(workspaceId, canvasId);
        if (!shelf.records.readDescriptor(workspaceId, canvasId)) return null;
        return shelf.comments.read(workspaceId, canvasId);
    }

    /**
     * Read, change and write a record's comments under the record's lock, so
     * two writers (even two stores) never drop each other's edit. `change`
     * returns null for "no change" (nothing is written). False when the record
     * does not exist.
     */
    updateComments(workspaceId: string, canvasId: string, change: (comments: CanvasComment[]) => CanvasComment[] | null): boolean {
        if (!isValidCanvasId(canvasId)) return false;
        const shelf = this.shelfOf(workspaceId, canvasId);
        return this.queue.runExclusive(workspaceId, canvasId, () => {
            if (!shelf.records.readDescriptor(workspaceId, canvasId)) return false;
            const next = change(shelf.comments.read(workspaceId, canvasId));
            if (next) shelf.comments.write(workspaceId, canvasId, next);
            return true;
        });
    }
}

function preview(text: string): string {
    const flat = text.replace(/\s+/g, ' ').trim();
    return flat.length > 60 ? `"${flat.slice(0, 60)}…"` : `"${flat}"`;
}
