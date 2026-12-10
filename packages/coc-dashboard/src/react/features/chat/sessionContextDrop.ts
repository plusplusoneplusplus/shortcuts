import { useEffect, useState } from 'react';
import type { LlmToolsConfig } from '@plusplusoneplusplus/coc-client';
import { useCocClient, useCloneBaseUrl } from '../../repos/cloneRouting';
import { getOrFetchConfig, peekConfig, configCacheKey } from '../../api/staticConfigCache';
import type { AttachedContextItem } from './hooks/useAttachedContext';
import {
    DIFF_SELECTION_CONTEXT_DRAG_KIND,
    DIFF_SELECTION_CONTEXT_DRAG_MIME,
    FILE_PATH_DRAG_MIME,
    FILE_PATH_DRAG_KIND,
    FILE_SELECTION_CONTEXT_KIND,
    GIT_COMMIT_CONTEXT_DRAG_KIND,
    GIT_FILE_CONTEXT_DRAG_KIND,
    GIT_RANGE_CONTEXT_DRAG_KIND,
    POINTER_CONTEXT_DRAG_MIME,
    PULL_REQUEST_CONTEXT_DRAG_KIND,
    RALPH_SESSION_CONTEXT_DRAG_KIND,
    RALPH_SESSION_CONTEXT_DRAG_MIME,
    SESSION_CONTEXT_BUNDLE_DRAG_MIME,
    SESSION_CONTEXT_DRAG_KIND,
    SESSION_CONTEXT_DRAG_MIME,
    WORK_ITEM_CONTEXT_DRAG_KIND,
    SENTINEL_TODO_CONTEXT_DRAG_KIND,
    createDiffSelectionContextDragPayload,
    createFileSelectionContextPayload,
    type DiffSelectionContextDragPayload,
    type FilePathDragPayload,
    type GitCommitContextDragPayload,
    type GitRangeContextDragPayload,
    type PointerContextDragPayload,
    type PullRequestContextDragPayload,
    type RalphSessionContextDragPayload,
    type RalphSessionContextPhase,
    type SessionContextAttachmentDragPayload,
    type SessionContextDragPayload,
    type SessionContextSourceStatus,
    type WorkItemContextDragPayload,
    type SentinelTodoContextDragPayload,
} from './sessionContextDrag';
import { sentinelTodoContextScopeError } from './sentinelTodoContext';
import { createGitFileContextPayload, gitFileContextDuplicateError, gitFileContextKey, gitFileContextScopeError } from './gitFileContext';
import { gitCommitContextKey, gitCommitContextScopeError } from './gitCommitContext';
import type { SentinelTodoOwner } from '../repo-detail/unified-right-panel/sentinelTodoPanelModel';
import { toForwardSlashes } from '@plusplusoneplusplus/coc-core/platform/path-utils';
import { getSourceCanvasDisplayPath } from './source-canvas/resolve';

export const MAX_ATTACHED_CONTEXT_ITEMS = 3;
export const MAX_SESSION_CONTEXT_ATTACHMENTS = MAX_ATTACHED_CONTEXT_ITEMS;

const ATTACHABLE_STATUSES = new Set<SessionContextSourceStatus>([
    'queued',
    'running',
    'completed',
    'failed',
    'cancelled',
]);

const RALPH_SESSION_PHASES = new Set<RalphSessionContextPhase>([
    'grilling',
    'executing',
    'complete',
    'failed',
]);

const MAX_TITLE_LENGTH = 160;

type SessionContextDataTransfer = Pick<DataTransfer, 'getData'> & {
    types?: Iterable<string>;
    dropEffect?: DataTransfer['dropEffect'];
};

/** The slice of a DataTransfer an OS (non-CoC) file drop needs. */
type OsFileDataTransfer = {
    types?: Iterable<string>;
    files?: ArrayLike<File> | null;
};

export type SessionContextDropValidation =
    | { ok: true; payload: SessionContextAttachmentDragPayload }
    | { ok: false; error: string };

type AttachedLogicalSessionContextItem =
    | Extract<AttachedContextItem, { kind: 'session' }>
    | Extract<AttachedContextItem, { kind: 'ralph-session' }>;

type AttachedLogicalContextItem =
    | AttachedLogicalSessionContextItem
    | Extract<AttachedContextItem, { kind: 'sentinel-todo' }>
    | Extract<AttachedContextItem, { kind: 'work-item' }>
    | Extract<AttachedContextItem, { kind: 'git-file' }>
    | Extract<AttachedContextItem, { kind: 'commit' }>
    | Extract<AttachedContextItem, { kind: 'range' }>
    | Extract<AttachedContextItem, { kind: 'pull-request' }>
    | Extract<AttachedContextItem, { kind: 'diff-selection' }>
    | Extract<AttachedContextItem, { kind: 'file-selection' }>;

function isLogicalSessionContextItem(item: AttachedContextItem): item is AttachedLogicalSessionContextItem {
    return item.kind === 'session' || item.kind === 'ralph-session';
}

function isLogicalContextItem(item: AttachedContextItem): item is AttachedLogicalContextItem {
    return isLogicalSessionContextItem(item)
        || item.kind === 'sentinel-todo'
        || item.kind === 'work-item'
        || item.kind === 'git-file'
        || item.kind === 'commit'
        || item.kind === 'range'
        || item.kind === 'pull-request'
        || item.kind === 'diff-selection'
        || item.kind === 'file-selection';
}

function getLogicalContextItems(items: AttachedContextItem[]): AttachedLogicalContextItem[] {
    return items.filter(isLogicalContextItem);
}

function getSessionContextItems(items: AttachedContextItem[]): AttachedLogicalSessionContextItem[] {
    return getLogicalContextItems(items).filter(isLogicalSessionContextItem);
}

function looksLikeLocalPath(value: string): boolean {
    return value.startsWith('/')
        || value.startsWith('~/')
        || /^[A-Za-z]:[\\/]/.test(value)
        || value.includes('\\');
}

function sanitizeDisplayText(value: string): string {
    const compact = value.replace(/\s+/g, ' ').trim();
    const withoutPaths = compact
        .replace(/(^|\s)~\/[^\s"'`<>]+/g, '$1[path]')
        .replace(/\b[A-Za-z]:[\\/][^\s"'`<>]+/g, '[path]')
        .replace(/(^|\s)\/[^\s"'`<>]+/g, '$1[path]');
    return withoutPaths.length > MAX_TITLE_LENGTH
        ? withoutPaths.slice(0, MAX_TITLE_LENGTH - 1) + '…'
        : withoutPaths;
}

function normalizeTimestamp(value: unknown): string | null {
    if (typeof value !== 'string' || !value.trim()) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeString(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizeNonNegativeInteger(value: unknown): number | null {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function normalizeOptionalNonNegativeInteger(value: unknown): number | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    const normalized = normalizeNonNegativeInteger(value);
    return normalized === null ? undefined : normalized;
}

function normalizeChildProcessIds(value: unknown): string[] | null {
    if (!Array.isArray(value) || value.length === 0) return null;
    const childProcessIds: string[] = [];
    for (const child of value) {
        const childProcessId = normalizeString(child);
        if (!childProcessId || looksLikeLocalPath(childProcessId)) return null;
        childProcessIds.push(childProcessId);
    }
    return childProcessIds;
}

function normalizeSessionContextPayload(value: unknown): SessionContextDragPayload | null {
    if (!value || typeof value !== 'object') return null;
    const record = value as Partial<SessionContextDragPayload>;
    const sourceWorkspaceId = normalizeString(record.sourceWorkspaceId);
    const sourceProcessId = normalizeString(record.sourceProcessId);
    const title = normalizeString(record.title);
    const status = normalizeString(record.status);
    const lastActivityAt = normalizeTimestamp(record.lastActivityAt);

    if (
        record.kind !== SESSION_CONTEXT_DRAG_KIND
        || record.version !== 1
        || !sourceWorkspaceId
        || !sourceProcessId
        || !status
        || !ATTACHABLE_STATUSES.has(status as SessionContextSourceStatus)
        || !lastActivityAt
        || looksLikeLocalPath(sourceWorkspaceId)
        || looksLikeLocalPath(sourceProcessId)
    ) {
        return null;
    }

    return {
        kind: SESSION_CONTEXT_DRAG_KIND,
        version: 1,
        sourceWorkspaceId,
        sourceProcessId,
        title: sanitizeDisplayText(title ?? sourceProcessId),
        status: status as SessionContextSourceStatus,
        lastActivityAt,
    };
}

function normalizeRalphSessionContextPayload(value: unknown): RalphSessionContextDragPayload | null {
    if (!value || typeof value !== 'object') return null;
    const record = value as Partial<RalphSessionContextDragPayload>;
    const sourceWorkspaceId = normalizeString(record.sourceWorkspaceId);
    const sourceRalphSessionId = normalizeString(record.sourceRalphSessionId);
    const title = normalizeString(record.title);
    const displayLabel = normalizeString(record.displayLabel);
    const phase = normalizeString(record.phase);
    const status = normalizeString(record.status);
    const lastActivityAt = normalizeTimestamp(record.lastActivityAt);
    const childProcessIds = normalizeChildProcessIds(record.childProcessIds);
    const processCount = normalizeNonNegativeInteger(record.processCount);
    const iterationCount = normalizeNonNegativeInteger(record.iterationCount);

    if (
        record.kind !== RALPH_SESSION_CONTEXT_DRAG_KIND
        || record.version !== 1
        || !sourceWorkspaceId
        || !sourceRalphSessionId
        || !title
        || !displayLabel
        || !phase
        || !RALPH_SESSION_PHASES.has(phase as RalphSessionContextPhase)
        || !status
        || !ATTACHABLE_STATUSES.has(status as SessionContextSourceStatus)
        || !lastActivityAt
        || !childProcessIds
        || processCount === null
        || processCount !== childProcessIds.length
        || iterationCount === null
        || looksLikeLocalPath(sourceWorkspaceId)
        || looksLikeLocalPath(sourceRalphSessionId)
    ) {
        return null;
    }

    return {
        kind: RALPH_SESSION_CONTEXT_DRAG_KIND,
        version: 1,
        sourceWorkspaceId,
        sourceRalphSessionId,
        title: sanitizeDisplayText(title),
        displayLabel: sanitizeDisplayText(displayLabel),
        phase: phase as RalphSessionContextPhase,
        status: status as SessionContextSourceStatus,
        lastActivityAt,
        childProcessIds,
        processCount,
        iterationCount,
    };
}

function normalizePointerId(value: unknown): string | null {
    const normalized = normalizeString(value);
    return normalized && !looksLikeLocalPath(normalized) ? normalized : null;
}

function normalizeOptionalDisplayText(value: unknown): string | undefined {
    const normalized = normalizeString(value);
    if (!normalized) return undefined;
    const sanitized = sanitizeDisplayText(normalized);
    return sanitized || undefined;
}

function normalizeWorkItemContextPayload(record: Partial<WorkItemContextDragPayload>, sourceWorkspaceId: string, label: string): WorkItemContextDragPayload | null {
    const workItemId = normalizePointerId(record.workItemId);
    if (!workItemId) return null;
    const workItemNumber = normalizeOptionalNonNegativeInteger(record.workItemNumber);
    const title = normalizeOptionalDisplayText(record.title);
    const status = normalizeOptionalDisplayText(record.status);
    const type = normalizeOptionalDisplayText(record.type);
    return {
        kind: WORK_ITEM_CONTEXT_DRAG_KIND,
        version: 1,
        sourceWorkspaceId,
        workItemId,
        ...(workItemNumber !== undefined ? { workItemNumber } : {}),
        label,
        ...(title ? { title } : {}),
        ...(status ? { status } : {}),
        ...(type ? { type } : {}),
    };
}

function normalizeGitCommitContextPayload(record: Partial<GitCommitContextDragPayload>, sourceWorkspaceId: string, label: string): GitCommitContextDragPayload | null {
    const commitHash = normalizePointerId(record.commitHash);
    const shortHash = normalizeOptionalDisplayText(record.shortHash);
    if (!commitHash || !shortHash) return null;
    const subject = normalizeOptionalDisplayText(record.subject ?? record.title);
    const sourceRoutingRef = record.sourceRoutingRef == null ? record.sourceRoutingRef : normalizePointerId(record.sourceRoutingRef);
    const sourceWorkspaceName = normalizeOptionalDisplayText(record.sourceWorkspaceName);
    if (record.sourceRoutingRef != null && !sourceRoutingRef) return null;
    return {
        kind: GIT_COMMIT_CONTEXT_DRAG_KIND,
        version: 1,
        sourceWorkspaceId,
        ...(sourceRoutingRef !== undefined ? { sourceRoutingRef } : {}),
        ...(sourceWorkspaceName ? { sourceWorkspaceName } : {}),
        commitHash,
        shortHash,
        label,
        ...(subject ? { subject, title: subject } : {}),
    };
}

function normalizeGitRangeContextPayload(record: Partial<GitRangeContextDragPayload>, sourceWorkspaceId: string, label: string): GitRangeContextDragPayload | null {
    const baseRef = normalizePointerId(record.baseRef);
    const headRef = normalizePointerId(record.headRef);
    if (!baseRef || !headRef) return null;
    const branchName = normalizeOptionalDisplayText(record.branchName ?? record.title);
    const mergeBase = normalizePointerId(record.mergeBase);
    const commitCount = normalizeOptionalNonNegativeInteger(record.commitCount);
    const fileCount = normalizeOptionalNonNegativeInteger(record.fileCount);
    return {
        kind: GIT_RANGE_CONTEXT_DRAG_KIND,
        version: 1,
        sourceWorkspaceId,
        baseRef,
        headRef,
        label,
        ...(branchName ? { branchName, title: branchName } : {}),
        ...(mergeBase ? { mergeBase } : {}),
        ...(commitCount !== undefined ? { commitCount } : {}),
        ...(fileCount !== undefined ? { fileCount } : {}),
    };
}

function normalizePullRequestContextPayload(record: Partial<PullRequestContextDragPayload>, sourceWorkspaceId: string, label: string): PullRequestContextDragPayload | null {
    const pullRequestId = normalizePointerId(record.pullRequestId);
    if (!pullRequestId) return null;
    const number = normalizeOptionalNonNegativeInteger(record.number);
    const title = normalizeOptionalDisplayText(record.title);
    const status = normalizeOptionalDisplayText(record.status);
    return {
        kind: PULL_REQUEST_CONTEXT_DRAG_KIND,
        version: 1,
        sourceWorkspaceId,
        pullRequestId,
        ...(number !== undefined ? { number } : {}),
        label,
        ...(title ? { title } : {}),
        ...(status ? { status } : {}),
    };
}

function normalizePointerContextPayload(value: unknown): PointerContextDragPayload | null {
    if (!value || typeof value !== 'object') return null;
    if ((value as { kind?: unknown }).kind === GIT_FILE_CONTEXT_DRAG_KIND) return createGitFileContextPayload(value);
    const record = value as Partial<PointerContextDragPayload>;
    const sourceWorkspaceId = normalizePointerId(record.sourceWorkspaceId);
    const label = normalizeOptionalDisplayText(record.label);

    if (record.version !== 1 || !sourceWorkspaceId || !label) return null;

    if (record.kind === WORK_ITEM_CONTEXT_DRAG_KIND) {
        return normalizeWorkItemContextPayload(record, sourceWorkspaceId, label);
    }
    if (record.kind === GIT_COMMIT_CONTEXT_DRAG_KIND) {
        return normalizeGitCommitContextPayload(record, sourceWorkspaceId, label);
    }
    if (record.kind === GIT_RANGE_CONTEXT_DRAG_KIND) {
        return normalizeGitRangeContextPayload(record, sourceWorkspaceId, label);
    }
    if (record.kind === PULL_REQUEST_CONTEXT_DRAG_KIND) {
        return normalizePullRequestContextPayload(record, sourceWorkspaceId, label);
    }
    return null;
}

export function dataTransferHasSessionContext(dataTransfer: SessionContextDataTransfer | null | undefined): boolean {
    if (!dataTransfer) return false;
    const types = Array.from(dataTransfer.types ?? []);
    return types.includes(SESSION_CONTEXT_DRAG_MIME)
        || types.includes(RALPH_SESSION_CONTEXT_DRAG_MIME)
        || types.includes(POINTER_CONTEXT_DRAG_MIME)
        || types.includes(DIFF_SELECTION_CONTEXT_DRAG_MIME)
        || types.includes(SESSION_CONTEXT_BUNDLE_DRAG_MIME);
}

/** True when the drag carries the Explorer's file-path payload (AC-02/AC-03). */
export function dataTransferHasFilePath(dataTransfer: SessionContextDataTransfer | null | undefined): boolean {
    if (!dataTransfer) return false;
    return Array.from(dataTransfer.types ?? []).includes(FILE_PATH_DRAG_MIME);
}

/**
 * Read the Explorer file-path payload. Paths are taken verbatim — they are
 * repo-relative by construction and a path from another workspace is inserted
 * as-is by design.
 */
export function readFilePathDragPayload(dataTransfer: SessionContextDataTransfer): FilePathDragPayload | null {
    const raw = dataTransfer.getData(FILE_PATH_DRAG_MIME);
    if (!raw) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as { kind?: unknown; version?: unknown; workspaceId?: unknown; paths?: unknown };
    if (record.kind !== FILE_PATH_DRAG_KIND || record.version !== 1) return null;
    const workspaceId = normalizeString(record.workspaceId);
    if (!workspaceId || !Array.isArray(record.paths)) return null;
    const paths = record.paths
        .map(value => normalizeString(value))
        .filter((value): value is string => value !== null);
    if (paths.length === 0) return null;
    return { kind: FILE_PATH_DRAG_KIND, version: 1, workspaceId, paths };
}

/**
 * The text a file-path drop inserts: each path backticked, single-space
 * separated, with one trailing space so the user can keep typing.
 */
export function formatFilePathInsertion(paths: readonly string[]): string {
    return paths.map(path => `\`${path}\``).join(' ') + ' ';
}

/**
 * The desktop preload's `webUtils.getPathForFile` bridge, or null outside the
 * Electron shell. `File.path` was removed in Electron 32+, so this bridge is
 * the only way to recover an absolute path for a file dragged in from the OS.
 * In a plain browser there is no bridge and an OS file drop stays unsupported.
 */
function getDesktopFilePathBridge(): ((file: File) => string | null) | null {
    if (typeof window === 'undefined') return null;
    const bridge = (window as {
        cocDesktop?: { isDesktop?: boolean; getPathForFile?: unknown };
    }).cocDesktop;
    if (!bridge || bridge.isDesktop !== true) return null;
    return typeof bridge.getPathForFile === 'function'
        ? bridge.getPathForFile as (file: File) => string | null
        : null;
}

/**
 * True when the drag looks like files coming from the OS file manager AND the
 * desktop bridge can resolve their paths. During `dragover` the browser hides
 * `dataTransfer.files`, so only the `types` list is trustworthy here — that is
 * why this checks the "Files" type rather than the file list.
 */
export function dataTransferHasOsFileDrag(
    dataTransfer: OsFileDataTransfer | null | undefined,
): boolean {
    if (!dataTransfer || !getDesktopFilePathBridge()) return false;
    return Array.from(dataTransfer.types ?? []).includes('Files');
}

/**
 * Absolute paths of the files in an OS drop, each mapped to a
 * workspace-relative path when it lives inside `workspaceRoot` and left
 * absolute otherwise. Returns an empty array outside the desktop shell, which
 * is the caller's signal to leave the drop alone.
 */
export function readOsFileDropPaths(
    dataTransfer: OsFileDataTransfer | null | undefined,
    workspaceRoot?: string | null,
): string[] {
    const bridge = getDesktopFilePathBridge();
    if (!bridge || !dataTransfer?.files) return [];
    const paths: string[] = [];
    for (const file of Array.from(dataTransfer.files)) {
        let fullPath: string | null = null;
        try {
            fullPath = bridge(file);
        } catch {
            fullPath = null;
        }
        if (typeof fullPath !== 'string') continue;
        const trimmed = fullPath.trim();
        if (!trimmed) continue;
        paths.push(toWorkspaceDropPath(trimmed, workspaceRoot));
    }
    return paths;
}

/**
 * Inside the workspace root -> repo-relative path; outside it (or with no known
 * root) -> the absolute path, unchanged. Both sides are normalized to forward
 * slashes so a Windows drop inserts the same shape as macOS/Linux.
 */
export function toWorkspaceDropPath(fullPath: string, workspaceRoot?: string | null): string {
    const normalizedFile = toForwardSlashes(fullPath);
    const root = typeof workspaceRoot === 'string' ? toForwardSlashes(workspaceRoot).trim() : '';
    return getSourceCanvasDisplayPath(normalizedFile, root || null);
}

/**
 * Splice the backticked paths into `text` at `cursorPos`, returning the new
 * text and the caret offset just after the inserted run. An out-of-range or
 * missing offset appends at the end, which is what a drop onto a composer that
 * was never focused should do.
 */
export function buildFilePathInsertion(
    text: string,
    cursorPos: number | null | undefined,
    paths: readonly string[],
): { text: string; cursorPos: number } {
    const insertion = formatFilePathInsertion(paths);
    const at = typeof cursorPos === 'number' && Number.isInteger(cursorPos) && cursorPos >= 0 && cursorPos <= text.length
        ? cursorPos
        : text.length;
    return {
        text: text.slice(0, at) + insertion + text.slice(at),
        cursorPos: at + insertion.length,
    };
}

export function dataTransferHasAnyData(dataTransfer: SessionContextDataTransfer | null | undefined): boolean {
    if (!dataTransfer) return false;
    return Array.from(dataTransfer.types ?? []).length > 0;
}

export function readSessionContextDragPayload(dataTransfer: SessionContextDataTransfer): SessionContextDragPayload | null {
    const raw = dataTransfer.getData(SESSION_CONTEXT_DRAG_MIME);
    if (!raw) return null;
    try {
        return normalizeSessionContextPayload(JSON.parse(raw));
    } catch {
        return null;
    }
}

export function readRalphSessionContextDragPayload(dataTransfer: SessionContextDataTransfer): RalphSessionContextDragPayload | null {
    const raw = dataTransfer.getData(RALPH_SESSION_CONTEXT_DRAG_MIME);
    if (!raw) return null;
    try {
        return normalizeRalphSessionContextPayload(JSON.parse(raw));
    } catch {
        return null;
    }
}

export function readPointerContextDragPayload(dataTransfer: SessionContextDataTransfer): PointerContextDragPayload | null {
    const raw = dataTransfer.getData(POINTER_CONTEXT_DRAG_MIME);
    if (!raw) return null;
    try {
        const value: unknown = JSON.parse(raw);
        return normalizeSentinelTodoContextPayload(value) ?? normalizePointerContextPayload(value);
    } catch {
        return null;
    }

    function normalizeSentinelTodoContextPayload(value: unknown): SentinelTodoContextDragPayload | null {
        if (!value || typeof value !== 'object') return null;
        const record = value as Partial<SentinelTodoContextDragPayload>;
        if (record.kind !== SENTINEL_TODO_CONTEXT_DRAG_KIND || record.version !== 1) return null;
        const sourceWorkspaceId = normalizePointerId(record.sourceWorkspaceId);
        const sourceProcessId = normalizePointerId(record.sourceProcessId);
        const todoItemId = normalizePointerId(record.todoItemId);
        const sourceRoutingRef = record.sourceRoutingRef === null ? null : normalizePointerId(record.sourceRoutingRef);
        if (!sourceWorkspaceId || !sourceProcessId || !todoItemId
            || (record.sourceRoutingRef !== null && !sourceRoutingRef)) return null;
        return {
            kind: SENTINEL_TODO_CONTEXT_DRAG_KIND, version: 1, sourceWorkspaceId, sourceProcessId, todoItemId,
            sourceRoutingRef,
            label: `To-do ${todoItemId}`,
            title: normalizeOptionalDisplayText(record.title),
        };
    }
}

/** Re-validate a diff-selection drop through the same builder the drag source uses. */
function normalizeDiffSelectionContextPayload(value: unknown): DiffSelectionContextDragPayload | null {
    if (!value || typeof value !== 'object') return null;
    const record = value as Partial<DiffSelectionContextDragPayload>;
    if (record.kind !== DIFF_SELECTION_CONTEXT_DRAG_KIND || record.version !== 1) return null;
    return createDiffSelectionContextDragPayload(record);
}

export function readDiffSelectionContextDragPayload(dataTransfer: SessionContextDataTransfer): DiffSelectionContextDragPayload | null {
    const raw = dataTransfer.getData(DIFF_SELECTION_CONTEXT_DRAG_MIME);
    if (!raw) return null;
    try {
        return normalizeDiffSelectionContextPayload(JSON.parse(raw));
    } catch {
        return null;
    }
}

export function readSessionContextDropPayload(dataTransfer: SessionContextDataTransfer): SessionContextAttachmentDragPayload | null {
    return readRalphSessionContextDragPayload(dataTransfer)
        ?? readPointerContextDragPayload(dataTransfer)
        ?? readDiffSelectionContextDragPayload(dataTransfer)
        ?? readSessionContextDragPayload(dataTransfer);
}

/** Normalize a raw bundle entry by dispatching on its declared kind. */
function normalizeAttachmentDragPayload(value: unknown): SessionContextAttachmentDragPayload | null {
    if (!value || typeof value !== 'object') return null;
    const kind = (value as { kind?: unknown }).kind;
    if (kind === SENTINEL_TODO_CONTEXT_DRAG_KIND) return normalizeSentinelTodoContextPayload(value);
    if (kind === RALPH_SESSION_CONTEXT_DRAG_KIND) return normalizeRalphSessionContextPayload(value);
    if (kind === SESSION_CONTEXT_DRAG_KIND) return normalizeSessionContextPayload(value);
    if (kind === DIFF_SELECTION_CONTEXT_DRAG_KIND) return normalizeDiffSelectionContextPayload(value);
    if (kind === FILE_SELECTION_CONTEXT_KIND) {
        return (value as { version?: unknown }).version === 1 ? createFileSelectionContextPayload(value) : null;
    }
    return normalizePointerContextPayload(value);
}

/**
 * Read the multi-select bundle carried by a drag started inside an active
 * selection (AC-02). Returns validated, logically-deduplicated payloads in the
 * bundle's order, or `[]` when no bundle MIME is present.
 */
export function readSessionContextBundleDragPayloads(dataTransfer: SessionContextDataTransfer): SessionContextAttachmentDragPayload[] {
    const raw = dataTransfer.getData(SESSION_CONTEXT_BUNDLE_DRAG_MIME);
    if (!raw) return [];
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return [];
    }
    if (!Array.isArray(parsed)) return [];
    const payloads: SessionContextAttachmentDragPayload[] = [];
    const seen = new Set<string>();
    for (const entry of parsed) {
        const payload = normalizeAttachmentDragPayload(entry);
        if (!payload) continue;
        const key = getPayloadLogicalKey(payload);
        if (seen.has(key)) continue;
        seen.add(key);
        payloads.push(payload);
    }
    return payloads;
}

/**
 * Read every session-context payload carried by a drop. A drag started inside a
 * multi-selection carries a bundle (AC-02) — return all its items; otherwise a
 * single-item drag returns `[payload]` (or `[]`).
 */
export function readSessionContextDropPayloads(dataTransfer: SessionContextDataTransfer): SessionContextAttachmentDragPayload[] {
    const bundle = readSessionContextBundleDragPayloads(dataTransfer);
    if (bundle.length > 0) return bundle;
    const single = readSessionContextDropPayload(dataTransfer);
    return single ? [single] : [];
}

function payloadIncludesProcess(payload: SessionContextAttachmentDragPayload, processId: string | null | undefined): boolean {
    if (!processId) return false;
    if (payload.kind === SESSION_CONTEXT_DRAG_KIND) return payload.sourceProcessId === processId;
    if (payload.kind === RALPH_SESSION_CONTEXT_DRAG_KIND) return payload.childProcessIds.includes(processId);
    return false;
}

export function getPayloadLogicalKey(payload: SessionContextAttachmentDragPayload): string {
    if (payload.kind === GIT_FILE_CONTEXT_DRAG_KIND) return gitFileContextKey(payload);
    if (payload.kind === SENTINEL_TODO_CONTEXT_DRAG_KIND) {
        return `sentinel-todo\0${payload.sourceRoutingRef ?? ''}\0${payload.sourceWorkspaceId}\0${payload.sourceProcessId}\0${payload.todoItemId}`;
    }
    if (payload.kind === SESSION_CONTEXT_DRAG_KIND) {
        return `session\0${payload.sourceWorkspaceId}\0${payload.sourceProcessId}`;
    }
    if (payload.kind === RALPH_SESSION_CONTEXT_DRAG_KIND) {
        return `ralph-session\0${payload.sourceWorkspaceId}\0${payload.sourceRalphSessionId}`;
    }
    if (payload.kind === WORK_ITEM_CONTEXT_DRAG_KIND) {
        return `work-item\0${payload.sourceWorkspaceId}\0${payload.workItemId}`;
    }
    if (payload.kind === GIT_COMMIT_CONTEXT_DRAG_KIND) {
        return gitCommitContextKey(payload);
    }
    if (payload.kind === GIT_RANGE_CONTEXT_DRAG_KIND) {
        return `range\0${payload.sourceWorkspaceId}\0${payload.baseRef}\0${payload.headRef}`;
    }
    if (payload.kind === DIFF_SELECTION_CONTEXT_DRAG_KIND) {
        return diffSelectionLogicalKey(payload);
    }
    if (payload.kind === FILE_SELECTION_CONTEXT_KIND) {
        return fileSelectionLogicalKey(payload);
    }
    const pullRequestRef = payload.number !== undefined ? `number:${payload.number}` : `id:${payload.pullRequestId}`;
    return `pull-request\0${payload.sourceWorkspaceId}\0${pullRequestRef}`;
}

/**
 * Two diff selections are the same attachment when they cover the same lines of
 * the same file in the same diff. The snippet itself is not part of the key.
 */
function diffSelectionLogicalKey(source: Pick<DiffSelectionContextDragPayload, 'sourceWorkspaceId' | 'filePath' | 'oldRange' | 'newRange' | 'ref'>): string {
    const range = (r: { start: number; end: number } | undefined) => r ? `${r.start}-${r.end}` : '';
    return `diff-selection\0${source.sourceWorkspaceId}\0${source.filePath}\0${range(source.oldRange)}\0${range(source.newRange)}\0${JSON.stringify(source.ref)}`;
}

/** Two file selections are the same attachment when they cover the same lines of the same file. */
function fileSelectionLogicalKey(source: { sourceWorkspaceId: string; filePath: string; range: { start: number; end: number } }): string {
    return `file-selection\0${source.sourceWorkspaceId}\0${source.filePath}\0${source.range.start}-${source.range.end}`;
}

function getItemLogicalKey(item: AttachedLogicalContextItem): string {
    if (item.kind === 'git-file') return gitFileContextKey(item);
    if (item.kind === 'sentinel-todo') {
        return `sentinel-todo\0${item.sourceRoutingRef ?? ''}\0${item.sourceWorkspaceId}\0${item.sourceProcessId}\0${item.todoItemId}`;
    }
    if (item.kind === 'session') return `session\0${item.sourceWorkspaceId}\0${item.sourceProcessId}`;
    if (item.kind === 'ralph-session') return `ralph-session\0${item.sourceWorkspaceId}\0${item.sourceRalphSessionId}`;
    if (item.kind === 'work-item') return `work-item\0${item.sourceWorkspaceId}\0${item.workItemId}`;
    if (item.kind === 'commit') return gitCommitContextKey(item);
    if (item.kind === 'range') return `range\0${item.sourceWorkspaceId}\0${item.baseRef}\0${item.headRef}`;
    if (item.kind === 'diff-selection') return diffSelectionLogicalKey(item);
    if (item.kind === 'file-selection') return fileSelectionLogicalKey(item);
    const pullRequestRef = item.number !== undefined ? `number:${item.number}` : `id:${item.pullRequestId}`;
    return `pull-request\0${item.sourceWorkspaceId}\0${pullRequestRef}`;
}

function duplicateErrorForPayload(payload: SessionContextAttachmentDragPayload): string {
    if (payload.kind === GIT_FILE_CONTEXT_DRAG_KIND) return gitFileContextDuplicateError(payload);
    if (payload.kind === SENTINEL_TODO_CONTEXT_DRAG_KIND) return 'This to-do is already attached to the message.';
    if (payload.kind === RALPH_SESSION_CONTEXT_DRAG_KIND) return 'This Ralph session is already attached to the message.';
    if (payload.kind === WORK_ITEM_CONTEXT_DRAG_KIND) return 'This work item is already attached to the message.';
    if (payload.kind === GIT_COMMIT_CONTEXT_DRAG_KIND) return 'This commit is already attached to the message.';
    if (payload.kind === GIT_RANGE_CONTEXT_DRAG_KIND) return 'This range is already attached to the message.';
    if (payload.kind === PULL_REQUEST_CONTEXT_DRAG_KIND) return 'This pull request is already attached to the message.';
    if (payload.kind === DIFF_SELECTION_CONTEXT_DRAG_KIND) return 'This diff selection is already attached to the message.';
    if (payload.kind === FILE_SELECTION_CONTEXT_KIND) return 'This file selection is already attached to the message.';
    return 'This session is already attached to the message.';
}

function duplicateErrorForItem(item: AttachedLogicalContextItem): string {
    if (item.kind === 'git-file') return gitFileContextDuplicateError(item);
    if (item.kind === 'sentinel-todo') return 'This to-do is already attached to the message.';
    if (item.kind === 'ralph-session') return 'This Ralph session is already attached to the message.';
    if (item.kind === 'work-item') return 'This work item is already attached to the message.';
    if (item.kind === 'commit') return 'This commit is already attached to the message.';
    if (item.kind === 'range') return 'This range is already attached to the message.';
    if (item.kind === 'pull-request') return 'This pull request is already attached to the message.';
    if (item.kind === 'diff-selection') return 'This diff selection is already attached to the message.';
    if (item.kind === 'file-selection') return 'This file selection is already attached to the message.';
    return 'This session is already attached to the message.';
}

function isDuplicatePayload(existingItems: AttachedLogicalContextItem[], payload: SessionContextAttachmentDragPayload): boolean {
    const payloadKey = getPayloadLogicalKey(payload);
    return existingItems.some(item => getItemLogicalKey(item) === payloadKey);
}

function isConversationRetrievalRequired(items: AttachedLogicalContextItem[]): boolean {
    return items.some(isLogicalSessionContextItem);
}

function carriesOwnSnippet(payload: SessionContextAttachmentDragPayload): boolean {
    return payload.kind === DIFF_SELECTION_CONTEXT_DRAG_KIND || payload.kind === FILE_SELECTION_CONTEXT_KIND;
}

export function validateSessionContextDrop(options: {
    payload: SessionContextAttachmentDragPayload | null;
    /** Defaults on; a composer that opts out of context attachments passes false. */
    featureEnabled?: boolean;
    activeWorkspaceId?: string | null;
    activeRoutingRef?: string | null;
    currentProcessId?: string | null;
    existingItems: AttachedContextItem[];
    canRetrieveConversations: boolean | null;
    sentinelTodoOwner?: SentinelTodoOwner | null;
}): SessionContextDropValidation {
    if (options.featureEnabled === false) {
        return { ok: false, error: 'Session context attachments are disabled.' };
    }
    if (!options.payload) {
        return { ok: false, error: 'Drop a supported CoC context item from this workspace to attach it as context.' };
    }
    if (options.payload.kind === SENTINEL_TODO_CONTEXT_DRAG_KIND) {
        const error = sentinelTodoContextScopeError(options.payload, options.sentinelTodoOwner);
        if (error) return { ok: false, error };
    }
    if (!options.activeWorkspaceId) {
        return { ok: false, error: 'Open a workspace before attaching context.' };
    }
    if (options.payload.kind === GIT_FILE_CONTEXT_DRAG_KIND) {
        const error = gitFileContextScopeError(options.payload, options.activeRoutingRef === undefined ? options.activeWorkspaceId : options.activeRoutingRef);
        if (error) return { ok: false, error };
    }
    if (options.payload.kind === GIT_COMMIT_CONTEXT_DRAG_KIND) {
        const error = gitCommitContextScopeError(options.payload, options.activeRoutingRef === undefined ? options.activeWorkspaceId : options.activeRoutingRef);
        if (error) return { ok: false, error };
    }
    // Snippets are self-contained; commits retain a server-bound source repo.
    if (options.payload.kind !== SENTINEL_TODO_CONTEXT_DRAG_KIND
        && options.payload.kind !== GIT_FILE_CONTEXT_DRAG_KIND
        && options.payload.kind !== GIT_COMMIT_CONTEXT_DRAG_KIND
        && !carriesOwnSnippet(options.payload) && options.payload.sourceWorkspaceId !== options.activeWorkspaceId) {
        return { ok: false, error: 'Only context from the active workspace can be attached.' };
    }
    if (payloadIncludesProcess(options.payload, options.currentProcessId)) {
        return {
            ok: false,
            error: options.payload.kind === RALPH_SESSION_CONTEXT_DRAG_KIND
                ? 'A follow-up cannot attach a Ralph session that includes the current chat.'
                : 'A follow-up cannot attach its own current session as context.',
        };
    }

    const contextItems = getLogicalContextItems(options.existingItems);
    if (isDuplicatePayload(contextItems, options.payload)) {
        return { ok: false, error: duplicateErrorForPayload(options.payload) };
    }
    if (contextItems.length >= MAX_ATTACHED_CONTEXT_ITEMS) {
        return { ok: false, error: `You can attach up to ${MAX_ATTACHED_CONTEXT_ITEMS} context items.` };
    }
    const requiresConversationRetrieval = options.payload.kind === SESSION_CONTEXT_DRAG_KIND || options.payload.kind === RALPH_SESSION_CONTEXT_DRAG_KIND;
    if (requiresConversationRetrieval && options.canRetrieveConversations === null) {
        return { ok: false, error: 'Checking conversation retrieval capability. Try again shortly.' };
    }
    if (requiresConversationRetrieval && options.canRetrieveConversations !== true) {
        return { ok: false, error: 'Conversation retrieval is not available for this chat.' };
    }

    return { ok: true, payload: options.payload };
}

export function validateSessionContextAttachmentsForSend(options: {
    featureEnabled?: boolean;
    activeWorkspaceId?: string | null;
    activeRoutingRef?: string | null;
    currentProcessId?: string | null;
    items: AttachedContextItem[];
    canRetrieveConversations: boolean | null | undefined;
    sentinelTodoOwner?: SentinelTodoOwner | null;
}): string | null {
    const contextItems = getLogicalContextItems(options.items);
    if (contextItems.length === 0) return null;
    for (const item of contextItems) {
        if (item.kind !== 'sentinel-todo') continue;
        const error = sentinelTodoContextScopeError(item, options.sentinelTodoOwner);
        if (error) return error;
    }

    if (options.featureEnabled === false) {
        return 'Session context attachments are disabled.';
    }
    if (!options.activeWorkspaceId) {
        return 'Open a workspace before attaching context.';
    }
    for (const item of contextItems) {
        if (item.kind !== 'commit' && item.kind !== 'git-file') continue;
        const scopeError = item.kind === 'git-file' ? gitFileContextScopeError : gitCommitContextScopeError;
        const error = scopeError(item, options.activeRoutingRef === undefined ? options.activeWorkspaceId : options.activeRoutingRef);
        if (error) return error;
    }
    if (contextItems.some(item => item.kind !== 'git-file' && item.kind !== 'commit' && item.kind !== 'sentinel-todo' && item.kind !== 'diff-selection' && item.kind !== 'file-selection' && item.sourceWorkspaceId !== options.activeWorkspaceId)) {
        return 'Only context from the active workspace can be attached.';
    }
    const selfAttachedItem = getSessionContextItems(options.items).find(item =>
        item.kind === 'session'
            ? item.sourceProcessId === options.currentProcessId
            : options.currentProcessId ? item.childProcessIds.includes(options.currentProcessId) : false
    );
    if (selfAttachedItem) {
        return selfAttachedItem.kind === 'ralph-session'
            ? 'A follow-up cannot attach a Ralph session that includes the current chat.'
            : 'A follow-up cannot attach its own current session as context.';
    }
    if (contextItems.length > MAX_ATTACHED_CONTEXT_ITEMS) {
        return `You can attach up to ${MAX_ATTACHED_CONTEXT_ITEMS} context items.`;
    }

    const seenItems = new Map<string, AttachedLogicalContextItem>();
    for (const item of contextItems) {
        const key = getItemLogicalKey(item);
        const duplicate = seenItems.get(key);
        if (duplicate) {
            return duplicateErrorForItem(duplicate);
        }
        seenItems.set(key, item);
    }

    if (isConversationRetrievalRequired(contextItems) && options.canRetrieveConversations == null) {
        return 'Checking conversation retrieval capability. Try again shortly.';
    }
    if (isConversationRetrievalRequired(contextItems) && options.canRetrieveConversations !== true) {
        return 'Conversation retrieval is not available for this chat.';
    }

    return null;
}

/** Derives conversation-retrieval availability from a workspace's LLM-tools config. */
function deriveRetrievalAvailable(config: LlmToolsConfig): boolean {
    const hasGetConversation = (config.tools ?? []).some(tool => tool.name === 'get_conversation');
    const disabled = config.disabledLlmTools ?? [];
    return config.conversationRetrievalAvailable === true
        && hasGetConversation
        && !disabled.includes('get_conversation');
}

export function useConversationRetrievalCapability(workspaceId: string | undefined, enabled = true): boolean | null {
    // AC-07: read the LLM-tools config from the selected clone's server.
    const cloneClient = useCocClient(workspaceId);
    const baseUrl = useCloneBaseUrl(workspaceId);
    // Seed from a warm workspace-config cache hit so a reopen resolves without a
    // transient null (AC-01: llm-tools-config is cached per workspace, so
    // switching conversations in the same workspace issues no refetch).
    const [available, setAvailable] = useState<boolean | null>(() => {
        if (!enabled || !workspaceId) return false;
        const cached = peekConfig<LlmToolsConfig>(configCacheKey.llmToolsConfig(workspaceId, baseUrl));
        return cached !== undefined ? deriveRetrievalAvailable(cached) : null;
    });

    useEffect(() => {
        if (!enabled || !workspaceId) {
            setAvailable(false);
            return;
        }

        const key = configCacheKey.llmToolsConfig(workspaceId, baseUrl);
        // Warm cache hit — resolve synchronously, no network round-trip (AC-01).
        const cached = peekConfig<LlmToolsConfig>(key);
        if (cached !== undefined) {
            setAvailable(deriveRetrievalAvailable(cached));
            return;
        }

        let cancelled = false;
        setAvailable(null);
        getOrFetchConfig(key, () => cloneClient.preferences.getLlmToolsConfig(workspaceId))
            .then((config) => {
                if (cancelled) return;
                setAvailable(deriveRetrievalAvailable(config));
            })
            .catch(() => {
                if (!cancelled) setAvailable(false);
            });

        return () => { cancelled = true; };
    }, [enabled, workspaceId, cloneClient, baseUrl]);

    return available;
}
