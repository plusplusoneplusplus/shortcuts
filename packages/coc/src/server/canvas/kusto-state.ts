/**
 * Kusto canvas state (type 'kusto'): the JSON a Kusto canvas keeps in its
 * content, so it reuses the canvas persistence, versioning and revision
 * checks. Parsing and the row cap live in coc-native; this binds them to
 * coc-shared's state types.
 */

import type { KustoCellValue, KustoChartConfig, KustoColumn, KustoRunInfo, KustoCanvasState } from '@plusplusoneplusplus/coc-shared/coc';
import {
    MAX_KUSTO_ROWS,
    createEmptyKustoState as createEmptyNative,
    parseKustoState as parseNative,
    serializeKustoState,
    truncateRows,
} from '@plusplusoneplusplus/coc-native';

export {
    MAX_KUSTO_ROWS,
    serializeKustoState,
    truncateRows,
    type KustoCellValue,
    type KustoChartConfig,
    type KustoColumn,
    type KustoRunInfo,
    type KustoCanvasState,
};

/** A blank Kusto canvas; cluster/database optionally pre-filled (AC-07). */
export function createEmptyKustoState(
    seed?: Partial<Pick<KustoCanvasState, 'query' | 'clusterUrl' | 'database' | 'chartConfig'>>,
): KustoCanvasState {
    return createEmptyNative(seed) as unknown as KustoCanvasState;
}

/**
 * Parse the canvas content JSON into a validated state, tolerating
 * partial/corrupt input by falling back to an empty state and re-enforcing
 * the row cap on read. Never throws.
 */
export function parseKustoState(content: string | undefined | null): KustoCanvasState {
    return parseNative(content) as unknown as KustoCanvasState;
}
