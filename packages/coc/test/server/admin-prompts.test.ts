/**
 * Tests for GET /api/admin/prompts endpoint and getBuiltInPrompts().
 */

import { describe, it, expect } from 'vitest';
import { getBuiltInPrompts } from '../../src/server/admin/admin-handler';

describe('getBuiltInPrompts', () => {
    it('Pipeline, Memory, and UI prompts are not editable', () => {
        const prompts = getBuiltInPrompts();
        const readOnlyPrompts = Object.values(prompts).filter(p => ['Pipeline', 'Memory', 'UI'].includes(p.group));
        for (const p of readOnlyPrompts) {
            expect(p.editable).toBeFalsy();
        }
    });
});
