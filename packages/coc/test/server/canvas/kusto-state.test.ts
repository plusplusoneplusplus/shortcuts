import { describe, it, expect } from 'vitest';
import { MAX_KUSTO_ROWS } from '@plusplusoneplusplus/coc-shared/coc';
import {
    parseKustoState,
    serializeKustoState,
    truncateRows,
    type KustoCanvasState,
} from '../../../src/server/canvas/kusto-state';

describe('kusto-state (AC-01 data model)', () => {
    describe('serialize/parse round-trip', () => {
        it('round-trips a fully populated Kusto state', () => {
            const state: KustoCanvasState = {
                query: 'StormEvents | take 3',
                clusterUrl: 'https://help.kusto.windows.net',
                database: 'Samples',
                columns: [
                    { name: 'State', type: 'string' },
                    { name: 'Count', type: 'long' },
                ],
                rows: [
                    ['TEXAS', 100],
                    ['KANSAS', 55],
                    ['FLORIDA', null],
                ],
                truncated: false,
                chartConfig: { type: 'bar', x: 'State', y: ['Count'], series: undefined },
                lastRun: { timestamp: '2026-07-18T00:00:00.000Z', status: 'success', rowCount: 3 },
            };

            const restored = parseKustoState(serializeKustoState(state));
            expect(restored.query).toBe(state.query);
            expect(restored.clusterUrl).toBe(state.clusterUrl);
            expect(restored.database).toBe(state.database);
            expect(restored.columns).toEqual(state.columns);
            expect(restored.rows).toEqual(state.rows);
            expect(restored.chartConfig).toEqual({ type: 'bar', x: 'State', y: ['Count'] });
            expect(restored.lastRun).toEqual(state.lastRun);
        });
    });

    describe('truncateRows (10k row cap)', () => {
        it('caps a result over 10k rows and flags truncation', () => {
            const rows = Array.from({ length: MAX_KUSTO_ROWS + 250 }, (_, i) => [i]);
            const result = truncateRows(rows);
            expect(result.truncated).toBe(true);
            expect(result.rows).toHaveLength(MAX_KUSTO_ROWS);
            expect(result.rows[MAX_KUSTO_ROWS - 1]).toEqual([MAX_KUSTO_ROWS - 1]);
        });

        it('treats exactly 10k rows as not truncated', () => {
            const rows = Array.from({ length: MAX_KUSTO_ROWS }, (_, i) => [i]);
            expect(truncateRows(rows).truncated).toBe(false);
        });
    });
});
