/**
 * History range selection for the chat list: flattens grouped rows (Ralph sessions, for-each and map-reduce runs, spawned trees) into selectable ranges.
 */

import { type RalphSession } from './ralph-session-grouping';
import { getForEachEntryTimestamp, type ForEachRunGroup } from './for-each-run-grouping';
import { getMapReduceEntryTimestamp, type MapReduceRunGroup } from './map-reduce-run-grouping';
import { collectSpawnedEntryTasks, getSpawnedEntryTimestamp, getSpawnedNodeId, type SpawnedTreeEntry, type SpawnedTreeNode } from './spawned-tree-grouping';

export const RALPH_SESSION_RANGE_ID_PREFIX = 'ralph-session:';
export const FOR_EACH_RUN_RANGE_ID_PREFIX = 'for-each-run:';
export const MAP_REDUCE_RUN_RANGE_ID_PREFIX = 'map-reduce-run:';

export type HistoryRangeRow =
    | { kind: 'task'; id: string; ralphSessionId?: string; ralphSessionSubIds?: string[]; forEachRunId?: string; forEachRunSubIds?: string[]; mapReduceRunId?: string; mapReduceRunSubIds?: string[] }
    | { kind: 'ralph-session'; id: string; sessionId: string; subIds: string[] }
    | { kind: 'for-each-run'; id: string; runId: string; subIds: string[] }
    | { kind: 'map-reduce-run'; id: string; runId: string; subIds: string[] }
    // A collapsed spawned-conversation node (the tree root, or a collapsed inner
    // node): its own row stands in for the whole hidden subtree, so `id` is the
    // node's real chat id and `subIds` are that node + every descendant. Expanded
    // spawned nodes are plain `task` rows instead (see buildHistoryRangeRows).
    | { kind: 'spawned-tree'; id: string; rootProcessId: string; subIds: string[] };

export type HistoryRangeInput = HistoryRangeRow | any;

function isRalphSessionEntry(entry: any): entry is RalphSession {
    return entry?.kind === 'ralph-session'
        && typeof entry.sessionId === 'string'
        && Array.isArray(entry.iterations);
}

function isForEachRunEntry(entry: any): entry is ForEachRunGroup {
    return entry?.kind === 'for-each-run'
        && typeof entry.runId === 'string'
        && Array.isArray(entry.children);
}

function isMapReduceRunEntry(entry: any): entry is MapReduceRunGroup {
    return entry?.kind === 'map-reduce-run'
        && typeof entry.runId === 'string'
        && Array.isArray(entry.children);
}

function isHistoryRangeRow(entry: any): entry is HistoryRangeRow {
    return (entry?.kind === 'task' && typeof entry.id === 'string')
        || (entry?.kind === 'ralph-session' && typeof entry.id === 'string' && Array.isArray(entry.subIds))
        || (entry?.kind === 'for-each-run' && typeof entry.id === 'string' && Array.isArray(entry.subIds))
        || (entry?.kind === 'map-reduce-run' && typeof entry.id === 'string' && Array.isArray(entry.subIds))
        // A spawned-tree range ROW carries `id` + `subIds`; a spawned-tree
        // grouping ENTRY (below) carries `root`/`rootProcessId` instead, so the
        // two never collide when a built row is re-normalized.
        || (entry?.kind === 'spawned-tree' && typeof entry.id === 'string' && Array.isArray(entry.subIds));
}

/**
 * A spawned-tree GROUPING entry (from spawned-tree-grouping), as opposed to a
 * built spawned-tree range ROW. The grouping entry always carries a `root`
 * node; the range row never does. buildHistoryRangeRows must distinguish them
 * because both share `kind === 'spawned-tree'`.
 */
function isSpawnedTreeGroupEntry(entry: any): entry is SpawnedTreeEntry {
    return entry?.kind === 'spawned-tree'
        && typeof entry.rootProcessId === 'string'
        && entry.root != null
        && typeof entry.root === 'object';
}

/** Pre-order chat ids for a spawned-tree node's subtree (the node, then its descendants). */
function collectSpawnedNodeSubtreeIds(node: SpawnedTreeNode): string[] {
    const ids: string[] = [];
    const walk = (current: SpawnedTreeNode) => {
        const id = getSpawnedNodeId(current);
        if (id) ids.push(id);
        for (const child of current.children) walk(child);
    };
    walk(node);
    return ids;
}

/**
 * Emit range rows for a spawned-tree node, mirroring exactly what SpawnedTreeRow
 * renders: a node whose children are collapsed becomes a single `spawned-tree`
 * unit row standing in for its whole hidden subtree; an expanded (or leaf) node
 * becomes a plain `task` row and we recurse into any visible children. This keeps
 * the visible-row set === the range-row set at every collapse depth.
 */
function pushSpawnedTreeRangeRows(
    node: SpawnedTreeNode,
    rootProcessId: string,
    collapsedSpawnedIds: ReadonlySet<string>,
    rows: HistoryRangeRow[],
): void {
    const nodeId = getSpawnedNodeId(node);
    if (!nodeId) return;
    const hasChildren = node.children.length > 0;
    if (hasChildren && collapsedSpawnedIds.has(nodeId)) {
        rows.push({ kind: 'spawned-tree', id: nodeId, rootProcessId, subIds: collectSpawnedNodeSubtreeIds(node) });
        return;
    }
    rows.push({ kind: 'task', id: nodeId });
    if (hasChildren) {
        for (const child of node.children) {
            pushSpawnedTreeRangeRows(child, rootProcessId, collapsedSpawnedIds, rows);
        }
    }
}

export function getRalphSessionRangeId(sessionId: string): string {
    return `${RALPH_SESSION_RANGE_ID_PREFIX}${sessionId}`;
}

export function getForEachRunRangeId(runId: string): string {
    return `${FOR_EACH_RUN_RANGE_ID_PREFIX}${runId}`;
}

export function getMapReduceRunRangeId(runId: string): string {
    return `${MAP_REDUCE_RUN_RANGE_ID_PREFIX}${runId}`;
}

export function getRalphSessionSubIds(session: RalphSession): string[] {
    return [session.grillingProcess?.id, ...session.iterations.map((iteration: any) => iteration?.id)]
        .filter((id): id is string => typeof id === 'string' && id.length > 0);
}

export function getForEachRunSubIds(group: ForEachRunGroup): string[] {
    const ids = [group.run.generationProcessId, ...group.children.map((child: any) => child?.id)]
        .filter((id): id is string => typeof id === 'string' && id.length > 0 && id !== group.runId);
    return Array.from(new Set(ids));
}

export function getMapReduceRunSubIds(group: MapReduceRunGroup): string[] {
    const ids = [group.run.generationProcessId, ...group.children.map((child: any) => child?.id)]
        .filter((id): id is string => typeof id === 'string' && id.length > 0 && id !== group.runId);
    return Array.from(new Set(ids));
}

export interface GroupSelectionState {
    /** Every child sub-id is in the active selection. */
    isFullySelected: boolean;
    /** At least one — but not all — child sub-ids are selected. */
    isPartiallySelected: boolean;
}

/**
 * Resolve a group header's selection state from its child sub-ids and the
 * active history selection (AC-06). A group is *fully* selected when every
 * child is in the selection, *partially* selected when some — but not all —
 * are, and neither when the group is empty or has no selected children. The
 * two flags are mutually exclusive so a header can render at most one of the
 * full / partial indicators.
 */
export function resolveGroupSelectionState(
    subIds: string[],
    selectedIds: ReadonlySet<string>,
): GroupSelectionState {
    if (subIds.length === 0) {
        return { isFullySelected: false, isPartiallySelected: false };
    }
    let selectedCount = 0;
    for (const id of subIds) {
        if (selectedIds.has(id)) { selectedCount++; }
    }
    const isFullySelected = selectedCount === subIds.length;
    return {
        isFullySelected,
        isPartiallySelected: selectedCount > 0 && !isFullySelected,
    };
}

export function buildHistoryRangeRows(
    entries: HistoryRangeInput[],
    expandedRalphSessionIds: ReadonlySet<string>,
    expandedForEachRunIds: ReadonlySet<string> = new Set(),
    expandedMapReduceRunIds: ReadonlySet<string> = new Set(),
    // Spawned trees are default-EXPANDED, so this is a set of COLLAPSED node ids
    // (mirroring collapsedSpawnedIds), unlike the expanded-id sets above.
    collapsedSpawnedIds: ReadonlySet<string> = new Set(),
): HistoryRangeRow[] {
    const rows: HistoryRangeRow[] = [];
    for (const entry of entries) {
        if (isRalphSessionEntry(entry)) {
            const subIds = getRalphSessionSubIds(entry);
            if (subIds.length === 0) continue;
            if (expandedRalphSessionIds.has(entry.sessionId)) {
                for (const id of subIds) {
                    rows.push({ kind: 'task', id, ralphSessionId: entry.sessionId, ralphSessionSubIds: subIds });
                }
            } else {
                rows.push({
                    kind: 'ralph-session',
                    id: getRalphSessionRangeId(entry.sessionId),
                    sessionId: entry.sessionId,
                    subIds,
                });
            }
            continue;
        }
        if (isForEachRunEntry(entry)) {
            const subIds = getForEachRunSubIds(entry);
            if (subIds.length === 0) continue;
            if (expandedForEachRunIds.has(entry.runId)) {
                for (const id of subIds) {
                    rows.push({ kind: 'task', id, forEachRunId: entry.runId, forEachRunSubIds: subIds });
                }
            } else {
                rows.push({
                    kind: 'for-each-run',
                    id: getForEachRunRangeId(entry.runId),
                    runId: entry.runId,
                    subIds,
                });
            }
            continue;
        }
        if (isMapReduceRunEntry(entry)) {
            const subIds = getMapReduceRunSubIds(entry);
            if (subIds.length === 0) continue;
            if (expandedMapReduceRunIds.has(entry.runId)) {
                for (const id of subIds) {
                    rows.push({ kind: 'task', id, mapReduceRunId: entry.runId, mapReduceRunSubIds: subIds });
                }
            } else {
                rows.push({
                    kind: 'map-reduce-run',
                    id: getMapReduceRunRangeId(entry.runId),
                    runId: entry.runId,
                    subIds,
                });
            }
            continue;
        }
        if (isSpawnedTreeGroupEntry(entry)) {
            pushSpawnedTreeRangeRows(entry.root, entry.rootProcessId, collapsedSpawnedIds, rows);
            continue;
        }
        if (isHistoryRangeRow(entry)) {
            rows.push(entry);
            continue;
        }
        if (typeof entry?.id === 'string' && entry.id.length > 0) {
            rows.push({ kind: 'task', id: entry.id });
        }
    }
    return rows;
}

function normalizeHistoryRangeRows(entries: HistoryRangeInput[]): HistoryRangeRow[] {
    return buildHistoryRangeRows(entries, new Set());
}

function getHistoryRangeRowSelectionIds(row: HistoryRangeRow): string[] {
    return row.kind === 'task' ? [row.id] : row.subIds;
}

export function addHistoryRangeRowSelectionIds(row: HistoryRangeRow, selected: Set<string>): void {
    for (const id of getHistoryRangeRowSelectionIds(row)) selected.add(id);
}

function getHistoryRangeRowGroupRangeId(row: HistoryRangeRow): string | null {
    if (row.kind === 'ralph-session') return row.id;
    if (row.kind === 'for-each-run') return row.id;
    if (row.kind === 'map-reduce-run') return row.id;
    // Spawned-tree unit rows are self-contained endpoints: they carry their own
    // subtree in `subIds` and never snap-expand an anchored sub-range to a whole
    // group (unlike ralph/for-each/map-reduce children), so they expose no group
    // range id. Sub-conversations stay independently range-selectable.
    if (row.kind === 'spawned-tree') return null;
    if (row.ralphSessionId) return getRalphSessionRangeId(row.ralphSessionId);
    if (row.forEachRunId) return getForEachRunRangeId(row.forEachRunId);
    if (row.mapReduceRunId) return getMapReduceRunRangeId(row.mapReduceRunId);
    return null;
}

function getHistoryRangeRowGroupSubIds(row: HistoryRangeRow): string[] {
    if (row.kind === 'ralph-session' || row.kind === 'for-each-run' || row.kind === 'map-reduce-run') return row.subIds;
    if (row.kind === 'spawned-tree') return row.subIds;
    return row.ralphSessionSubIds ?? row.forEachRunSubIds ?? row.mapReduceRunSubIds ?? [];
}

function historyRangeRowMatchesId(row: HistoryRangeRow, id: string): boolean {
    return row.id === id
        || getHistoryRangeRowGroupRangeId(row) === id
        || (row.kind !== 'task' && row.subIds.includes(id));
}

function findHistoryRangeGroupForId(
    rows: HistoryRangeRow[],
    id: string,
    options: { endpointOnly?: boolean } = {},
): { rangeId: string; subIds: string[] } | null {
    for (const row of rows) {
        const rangeId = getHistoryRangeRowGroupRangeId(row);
        if (!rangeId) continue;
        const subIds = getHistoryRangeRowGroupSubIds(row);
        const isEndpoint = row.id === id || rangeId === id;
        if (isEndpoint || (!options.endpointOnly && subIds.includes(id))) {
            return { rangeId, subIds };
        }
    }
    return null;
}

export function resolveHistoryRangeSelection(
    entries: HistoryRangeInput[],
    anchorId: string,
    targetId: string,
): Set<string> | null {
    const rows = normalizeHistoryRangeRows(entries);
    let anchorIndex = rows.findIndex(row => historyRangeRowMatchesId(row, anchorId));
    const targetIndex = rows.findIndex(row => historyRangeRowMatchesId(row, targetId));
    if (anchorIndex === -1 || targetIndex === -1) return null;

    const anchorGroup = findHistoryRangeGroupForId(rows, anchorId);
    const targetEndpointGroup = findHistoryRangeGroupForId(rows, targetId, { endpointOnly: true });
    if (anchorGroup) {
        const boundaryIndex = rows.findIndex(row => getHistoryRangeRowGroupRangeId(row) === anchorGroup.rangeId);
        if (boundaryIndex !== -1) anchorIndex = boundaryIndex;
    }

    const [lo, hi] = anchorIndex < targetIndex ? [anchorIndex, targetIndex] : [targetIndex, anchorIndex];
    const selected = new Set<string>();
    for (const row of rows.slice(lo, hi + 1)) {
        addHistoryRangeRowSelectionIds(row, selected);
    }
    anchorGroup?.subIds.forEach(id => selected.add(id));
    targetEndpointGroup?.subIds.forEach(id => selected.add(id));
    return selected;
}

export function resolveListEntryTimestamp(entry: any): number {
    if (entry.kind === 'for-each-run') return getForEachEntryTimestamp(entry);
    if (entry.kind === 'map-reduce-run') return getMapReduceEntryTimestamp(entry);
    if (entry.kind === 'spawned-tree') return getSpawnedEntryTimestamp(entry);
    if (entry.kind === 'group' || entry.kind === 'ralph-session') return entry.latestTimestamp;
    const ts = entry.lastActivityAt ?? entry.endTime ?? entry.completedAt ?? entry.startTime ?? entry.startedAt ?? entry.createdAt ?? 0;
    return typeof ts === 'number' ? ts : +new Date(ts);
}

export function getEntryChildTasks(entry: any): any[] {
    if (entry?.kind === 'ralph-session') {
        return [entry.grillingProcess, ...entry.iterations].filter(Boolean);
    }
    if (entry?.kind === 'for-each-run') {
        return entry.children;
    }
    if (entry?.kind === 'map-reduce-run') {
        return entry.children;
    }
    if (entry?.kind === 'group') {
        return entry.children;
    }
    if (entry?.kind === 'spawned-tree') {
        return collectSpawnedEntryTasks(entry);
    }
    return [entry];
}

export function entryHasUnseen(entry: any, unseenProcessIds?: Set<string>): boolean {
    if (!unseenProcessIds) return false;
    if (entry?.kind === 'group') {
        return entry.children.some((child: any) => unseenProcessIds.has(child.id));
    }
    if (entry?.kind === 'ralph-session' || entry?.kind === 'for-each-run' || entry?.kind === 'map-reduce-run' || entry?.kind === 'spawned-tree') {
        return !!entry.hasUnseen;
    }
    return unseenProcessIds.has(entry.id);
}
