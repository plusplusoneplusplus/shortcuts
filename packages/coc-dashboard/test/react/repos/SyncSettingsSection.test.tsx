/**
 * AC-06 (UI half): the Git Sync panel's account of the one-time initial merge.
 *
 * The engine already produces the report and serves it on SyncStatus; what these
 * pin is that a user who never reads a git log learns what the merge did — which
 * notes the AI combined, and which binaries it could not.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { NotesMirrorSchema, type NotesMirror, type NotesMirrorReconcile, type NotesMirrorResolution, NotesMirrorReconcileSchema, NotesMirrorResolutionSchema } from '@plusplusoneplusplus/coc-api';

const gitRpc = vi.hoisted(() => ({ getStatus: vi.fn(), run: vi.fn() }));
vi.mock('../../../src/react/api/rpc', async importOriginal => ({
    ...(await importOriginal<object>()),
    createRpcClient: () => gitRpc,
}));

const mockClient = vi.hoisted(() => ({
    options: {},
    preferences: {
        getRepo: vi.fn(),
        patchRepo: vi.fn(),
    },
}));

vi.mock('../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => mockClient,
    getSpaCocClientErrorMessage: (error: unknown, fallback: string) =>
        error instanceof Error ? error.message : fallback,
}));

vi.mock('../../../src/react/contexts/ToastContext', () => ({
    useGlobalToast: () => ({ addToast: vi.fn() }),
}));

import {
    SyncSettingsSection,
    reconcileSummaryText,
} from '../../../src/react/features/repo-settings/SyncSettingsSection';

/** The north-star demo's merge: A, B (AI-combined), C from here; D, E from the remote. */
const at = timestampFromDate(new Date('2026-07-16T15:40:00.000Z'));
const demoReport: NotesMirrorReconcile = create(NotesMirrorReconcileSchema, {
    counts: { identical: 0, addedFromLocal: 2, keptFromRemote: 2, combined: 1, keptBothBinary: 0 },
    total: 5,
    combined: ['b.md'],
    flagged: [],
    backupTag: 'sync-backup/20260716T154000Z',
    mergedCommit: 'abc1234',
    reconciledAt: at,
});

function makeStatus(overrides: Omit<MessageInitShape<typeof NotesMirrorSchema>, '$typeName'> = {}): NotesMirror {
    return create(NotesMirrorSchema, { enabled: true, lastSyncTime: at, ...overrides });
}

async function renderPanel(status: NotesMirror) {
    gitRpc.getStatus.mockResolvedValue({ notesMirror: status });
    mockClient.preferences.getRepo.mockResolvedValue({ sync: { gitRemote: 'git@example.com:me/notes.git', intervalMinutes: 5 } });
    render(<SyncSettingsSection workspaceId="ws-1" />);
    await waitFor(() => expect(screen.getByTestId('sync-status-pill')).toBeTruthy());
}

beforeEach(() => {
    vi.clearAllMocks();
});

describe('SyncSettingsSection — initial reconcile report', () => {
    it('tells the demo story in one sentence once the merge has run', async () => {
        await renderPanel(makeStatus({ reconcileReport: demoReport }));

        expect(screen.getByTestId('sync-reconcile-summary').textContent).toBe(
            'Merged 5 notes — 0 identical, 2 added from this device, 2 kept from remote, ' +
            '1 combined by AI (b.md). Review recommended.',
        );
    });

    it('names every AI-combined note, since a count alone is not reviewable', async () => {
        await renderPanel(makeStatus({
            reconcileReport: {
                ...demoReport,
                counts: { ...demoReport.counts, combined: 2 },
                combined: ['b.md', 'notes/deep/c.md'],
            },
        }));

        const text = screen.getByTestId('sync-reconcile-summary').textContent ?? '';
        expect(text).toContain('2 combined by AI (b.md, notes/deep/c.md)');
    });

    it('points at where a flagged binary local copy was parked', async () => {
        await renderPanel(makeStatus({
            reconcileReport: {
                ...demoReport,
                counts: { ...demoReport.counts, keptBothBinary: 1 },
                flagged: [{ path: 'img/logo.png', localVariantPath: 'img/logo.local.png' }],
            },
        }));

        const flagged = screen.getByTestId('sync-reconcile-flagged').textContent ?? '';
        expect(flagged).toContain('img/logo.png');
        expect(flagged).toContain('img/logo.local.png');
    });

    it('surfaces the backup tag, so the undo is discoverable without a git log', async () => {
        await renderPanel(makeStatus({ reconcileReport: demoReport }));

        expect(screen.getByTestId('sync-reconcile-backup').textContent).toContain('sync-backup/20260716T154000Z');
    });

    it('shows nothing about a first merge when none established this mirror', async () => {
        await renderPanel(makeStatus({ reconcileReport: undefined }));

        expect(screen.queryByTestId('sync-reconcile-report')).toBeNull();
        expect(screen.queryByTestId('sync-reconcile-progress')).toBeNull();
    });

    it('says it is merging rather than syncing, because the merge runs far longer', async () => {
        await renderPanel(makeStatus({ inProgress: true, reconcileInProgress: true }));

        expect(screen.getByTestId('sync-status-pill').textContent).toContain('Merging notes');
        expect(screen.getByTestId('sync-reconcile-progress').textContent).toContain('nothing is deleted');
    });

    it('reports the in-progress merge, not the stale report, when one heals an unrelated remote', async () => {
        // Both are true at once on the self-healing path: a marker (and its report)
        // already exist when the pull hits unrelated histories and re-merges.
        await renderPanel(makeStatus({ inProgress: true, reconcileInProgress: true, reconcileReport: demoReport }));

        expect(screen.getByTestId('sync-reconcile-progress')).toBeTruthy();
        expect(screen.queryByTestId('sync-reconcile-report')).toBeNull();
    });

    it('disables Sync Now while the merge is running', async () => {
        await renderPanel(makeStatus({ inProgress: true, reconcileInProgress: true }));

        expect((screen.getByTestId('btn-sync-trigger') as HTMLButtonElement).disabled).toBe(true);
    });
});

describe('SyncSettingsSection — push-pending state', () => {
    it('shows an amber "Push pending" pill when a push is waiting to land', async () => {
        await renderPanel(makeStatus({ pushPending: true, lastPushError: 'remote rejected' }));

        expect(screen.getByTestId('sync-status-pill').textContent).toContain('Push pending');
    });

    it('surfaces the push failure detail so it is discoverable without the console', async () => {
        await renderPanel(makeStatus({ pushPending: true, lastPushError: 'remote rejected the push' }));

        expect(screen.getByTestId('sync-push-pending-detail').textContent).toContain('remote rejected the push');
    });

    it('still shows OK when nothing is pending', async () => {
        await renderPanel(makeStatus());

        expect(screen.getByTestId('sync-status-pill').textContent).toContain('OK');
        expect(screen.queryByTestId('sync-push-pending-detail')).toBeNull();
    });

    it('lets a hard error win over a pending push', async () => {
        await renderPanel(makeStatus({ lastError: 'boom', pushPending: true, lastPushError: 'also stuck' }));

        // A hard error means the tick didn't complete at all, so it takes precedence.
        expect(screen.getByTestId('sync-status-pill').textContent).toContain('Error');
    });
});

describe('SyncSettingsSection — steady-state resolution report', () => {
    const resolution: NotesMirrorResolution = create(NotesMirrorResolutionSchema, {
        resolvedAt: at,
        commit: 'def5678',
        files: [
            { path: 'work/a.md', strategy: 'ai' },
            { path: 'b.md', strategy: 'simple' },
        ],
    });

    it('lists each resolved note with how it was merged', async () => {
        await renderPanel(makeStatus({ lastResolution: resolution }));

        const text = screen.getByTestId('sync-resolution-files').textContent ?? '';
        expect(text).toContain('work/a.md');
        expect(text).toContain('combined (AI)');
        expect(text).toContain('b.md');
        expect(text).toContain('combined (textual)');
    });

    it('marks a dropped-edit fallback as lossy and visually distinct', async () => {
        await renderPanel(makeStatus({
            lastResolution: {
                ...resolution,
                files: [{ path: 'c.md', strategy: 'keptRemoteFallback' }],
            },
        }));

        const item = screen.getByText(/c\.md/);
        expect(item.textContent).toContain("kept remote copy, this device's edit dropped");
        // The lossy case is rendered in the red error color, not the muted grey.
        expect(item.className).toContain('f85149');
    });

    it('renders nothing about a last merge when none has run', async () => {
        await renderPanel(makeStatus({ lastResolution: undefined }));

        expect(screen.queryByTestId('sync-resolution-report')).toBeNull();
    });
});

describe('reconcileSummaryText', () => {
    it('keeps zero counts rather than dropping the clause', () => {
        const text = reconcileSummaryText({
            ...demoReport,
            counts: { identical: 5, addedFromLocal: 0, keptFromRemote: 0, combined: 0, keptBothBinary: 0 },
            total: 5,
            combined: [],
        });
        expect(text).toContain('0 added from this device');
        expect(text).toContain('0 kept from remote');
    });

    it('does not recommend a review when the merge had nothing to resolve', () => {
        const text = reconcileSummaryText({
            ...demoReport,
            counts: { identical: 2, addedFromLocal: 3, keptFromRemote: 0, combined: 0, keptBothBinary: 0 },
            combined: [],
            flagged: [],
        });
        expect(text).not.toContain('Review recommended');
        expect(text).not.toContain('(');
    });

    it('recommends a review for a flagged binary even with nothing AI-combined', () => {
        const text = reconcileSummaryText({
            ...demoReport,
            counts: { identical: 0, addedFromLocal: 0, keptFromRemote: 0, combined: 0, keptBothBinary: 1 },
            total: 1,
            combined: [],
            flagged: [{ path: 'a.png', localVariantPath: 'a.local.png' }],
        });
        expect(text).toContain('Review recommended');
    });

    it('says "note" for a single note', () => {
        const text = reconcileSummaryText({
            ...demoReport,
            counts: { identical: 1, addedFromLocal: 0, keptFromRemote: 0, combined: 0, keptBothBinary: 0 },
            total: 1,
            combined: [],
        });
        expect(text).toContain('Merged 1 note —');
    });
});
