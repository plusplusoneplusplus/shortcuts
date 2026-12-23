/**
 * Section 2: validateExportPayload — Required Fields checks
 *
 * These are pure unit tests — no HTTP server or file system required.
 */

import { describe, it, expect } from 'vitest';
import {
    validateExportPayload,
    EXPORT_SCHEMA_VERSION,
} from '@plusplusoneplusplus/coc-server';

// ============================================================================
// Helpers
// ============================================================================

/** Build a minimal valid payload that passes all validation checks. */
function validBase() {
    return {
        version: EXPORT_SCHEMA_VERSION,
        exportedAt: new Date().toISOString(),
        metadata: { processCount: 0, workspaceCount: 0, queueFileCount: 0 },
        processes: [],
        workspaces: [],
        queueHistory: [],
        preferences: {},
    };
}

// ============================================================================
// Section 2: Required Fields
// ============================================================================

describe('validateExportPayload — Section 2: Required Fields', () => {
    it('accepts valid payload with all required fields', () => {
        const result = validateExportPayload(validBase());
        expect(result.valid).toBe(true);
        expect(result.error).toBeUndefined();
    });

    it('rejects preferences: null', () => {
        const result = validateExportPayload({ ...validBase(), preferences: null } as any);
        expect(result.valid).toBe(false);
        expect(result.error).toContain('preferences');
    });

    it('accepts processes[0] missing nested "id" — nested process fields are not validated', () => {
        // validateExportPayload only checks top-level structure, not process contents
        const payload = {
            ...validBase(),
            processes: [{ type: 'clarification', status: 'completed' }],
        };
        const result = validateExportPayload(payload);
        expect(result.valid).toBe(true);
    });
});
