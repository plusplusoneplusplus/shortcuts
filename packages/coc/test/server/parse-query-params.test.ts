/**
 * parseQueryParams — Comprehensive Validation Tests (Sections 1–4)
 *
 * Tests the `parseQueryParams` utility exported from api-handler.ts.
 * Documents current behaviour: unknown/invalid values are silently
 * ignored (filter field left undefined) rather than throwing.
 */

import { describe, it, expect } from 'vitest';
import { parseQueryParams } from '../../src/server/core/api-handler';

// ============================================================================
// Section 1: Status Filter
// ============================================================================

describe('parseQueryParams — status filter', () => {
    it('silently ignores unknown status values (current behaviour)', () => {
        // Invalid values are filtered out; status becomes undefined when nothing valid remains.
        const filter = parseQueryParams('http://x/api/processes?status=unknown_value');
        expect(filter.status).toBeUndefined();
    });

    it('accepts comma-separated list mixing valid and invalid values — keeps valid only', () => {
        const filter = parseQueryParams('http://x/api/processes?status=running,unknown_value,completed');
        expect(filter.status).toEqual(expect.arrayContaining(['running', 'completed']));
        expect(filter.status).not.toContain('unknown_value');
    });

    // Multi-value array behaviour (e.g. ?status=running&status=completed)
    it('ignores status when it appears multiple times as array (url.parse returns array, not string)', () => {
        // Node url.parse returns an array for repeated keys; the code checks typeof === 'string'
        // so the array is ignored and status remains undefined.
        const filter = parseQueryParams('http://x/api/processes?status=running&status=completed');
        // Both values are valid but url.parse returns array → code ignores it → undefined
        expect(filter.status).toBeUndefined();
    });
});

// ============================================================================
// Section 2: Pagination (limit / offset)
// ============================================================================

describe('parseQueryParams — pagination', () => {
    it('parses ?limit=10 as integer 10', () => {
        const filter = parseQueryParams('http://x/api/processes?limit=10');
        expect(filter.limit).toBe(10);
    });

    it('ignores ?limit=0 (not positive; silently dropped)', () => {
        const filter = parseQueryParams('http://x/api/processes?limit=0');
        expect(filter.limit).toBeUndefined();
    });

    it('ignores ?limit=abc (NaN; silently dropped)', () => {
        const filter = parseQueryParams('http://x/api/processes?limit=abc');
        expect(filter.limit).toBeUndefined();
    });

    it('accepts ?offset=0 (zero offset is valid)', () => {
        const filter = parseQueryParams('http://x/api/processes?offset=0');
        expect(filter.offset).toBe(0);
    });

    it('ignores ?offset=-1 (negative; silently dropped)', () => {
        const filter = parseQueryParams('http://x/api/processes?offset=-1');
        expect(filter.offset).toBeUndefined();
    });
});

// ============================================================================
// Section 3: Date Range (since)
// ============================================================================

describe('parseQueryParams — date range (since)', () => {
    it('parses a valid ISO date-time string into a Date object', () => {
        const filter = parseQueryParams('http://x/api/processes?since=2024-01-01T00:00:00Z');
        expect(filter.since).toBeInstanceOf(Date);
        expect(filter.since?.toISOString()).toBe('2024-01-01T00:00:00.000Z');
    });

    it('silently ignores non-date strings (silently dropped)', () => {
        const filter = parseQueryParams('http://x/api/processes?since=not-a-date');
        expect(filter.since).toBeUndefined();
    });
});

// ============================================================================
// Section 4: Exclude Fields
// ============================================================================

describe('parseQueryParams — exclude fields', () => {
    it('silently ignores unknown exclude field', () => {
        const filter = parseQueryParams('http://x/api/processes?exclude=unknownField');
        expect(filter.exclude).toBeUndefined();
    });

    it('accepts multiple valid exclude fields via comma separation', () => {
        const filter = parseQueryParams('http://x/api/processes?exclude=conversation,toolCalls');
        expect(filter.exclude).toEqual(expect.arrayContaining(['conversation', 'toolCalls']));
    });
});
