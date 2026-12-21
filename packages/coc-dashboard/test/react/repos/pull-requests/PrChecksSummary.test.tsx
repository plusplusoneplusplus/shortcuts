/** Tests for the shared check-status labels, icons and summary counts. */
import { describe, it, expect } from 'vitest';
import {
    summarizeCheckRows,
    checkStatusLabel,
    checkStatusEmoji,
} from '../../../../src/react/features/pull-requests/PrChecksSummary';
import type { PrCheckRow, CheckStatus } from '../../../../src/react/features/pull-requests/pr-derived-data';

function row(status: CheckStatus, overrides: Partial<PrCheckRow> = {}): PrCheckRow {
    return {
        id: overrides.id ?? `${status}-${Math.random().toString(36).slice(2, 7)}`,
        name: overrides.name ?? `check-${status}`,
        status,
        duration: overrides.duration ?? '',
        interpretation: overrides.interpretation ?? '',
        ...overrides,
    };
}

const MIXED_ROWS: PrCheckRow[] = [
    row('success', { id: 'c1', name: 'build', detailsUrl: 'https://ci/build' }),
    row('success', { id: 'c2', name: 'lint' }),
    row('failure', { id: 'c3', name: 'unit', detailsUrl: 'https://ci/unit' }),
    row('pending', { id: 'c4', name: 'e2e' }),
    row('running', { id: 'c5', name: 'integration' }),
    row('skipped', { id: 'c6', name: 'deploy' }),
    row('warning', { id: 'c7', name: 'coverage' }),
    row('cancelled', { id: 'c8', name: 'canary' }),
    row('unknown', { id: 'c9', name: 'mystery' }),
];

describe('summarizeCheckRows', () => {
    it('tallies a mixed-state PR into the right buckets (running folds into pending)', () => {
        expect(summarizeCheckRows(MIXED_ROWS)).toEqual({
            total: 9,
            passing: 2,
            failing: 1,
            pending: 2, // pending + running
            skipped: 1,
            warning: 1,
            cancelled: 1,
            unknown: 1,
        });
    });

    it('returns an all-zero summary for no rows', () => {
        expect(summarizeCheckRows([])).toEqual({
            total: 0, passing: 0, failing: 0, pending: 0, skipped: 0, warning: 0, cancelled: 0, unknown: 0,
        });
    });

    it('total equals the sum of the per-status buckets (lossless)', () => {
        const s = summarizeCheckRows(MIXED_ROWS);
        const sum = s.passing + s.failing + s.pending + s.skipped + s.warning + s.cancelled + s.unknown;
        expect(sum).toBe(s.total);
    });
});

describe('checkStatusLabel / checkStatusEmoji (shared with PrChecksTable)', () => {
    it('maps each status to a stable human label', () => {
        expect(checkStatusLabel('success')).toBe('Passed');
        expect(checkStatusLabel('failure')).toBe('Failed');
        expect(checkStatusLabel('pending')).toBe('Pending');
        expect(checkStatusLabel('running')).toBe('Running');
        expect(checkStatusLabel('skipped')).toBe('Skipped');
        expect(checkStatusLabel('warning')).toBe('Needs review');
        expect(checkStatusLabel('cancelled')).toBe('Cancelled');
        expect(checkStatusLabel('unknown')).toBe('Unknown');
    });

    it('returns a non-empty glyph for every status', () => {
        for (const status of ['success', 'failure', 'pending', 'running', 'skipped', 'warning', 'cancelled', 'unknown'] as CheckStatus[]) {
            expect(checkStatusEmoji(status).length).toBeGreaterThan(0);
        }
    });
});
