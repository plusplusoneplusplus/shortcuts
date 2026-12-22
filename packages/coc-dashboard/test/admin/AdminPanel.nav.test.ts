/**
 * Unit tests for AdminPanel navigation configuration —
 * AC-02 (sidebar group reorganization), and models removal (standalone Models page removed;
 * model management moved to Agent Provider page).
 *
 * These tests verify the static nav data (exported constants) rather than rendering
 * the full component, which would require extensive mocking of API calls and lazy
 * components.
 */

import { describe, it, expect } from 'vitest';
import { ALL_TOOL_NAV_ITEMS } from '../../src/react/admin/AdminPanel';

// ── ALL_TOOL_NAV_ITEMS ────────────────────────────────────────────────────────

describe('ALL_TOOL_NAV_ITEMS', () => {
    it('includes a skills entry', () => {
        const item = ALL_TOOL_NAV_ITEMS.find(i => i.tab === 'skills');
        expect(item).toBeDefined();
        expect(item?.label).toBe('Skills');
    });

    it('does not include a standalone models entry (moved to Agent Provider)', () => {
        const item = ALL_TOOL_NAV_ITEMS.find(i => i.tab === 'models' as string);
        expect(item).toBeUndefined();
        const ids = ALL_TOOL_NAV_ITEMS.map(i => i.id);
        expect(ids).not.toContain('models-toggle');
    });

    it('includes a dreams-admin entry (Dreams tab)', () => {
        const item = ALL_TOOL_NAV_ITEMS.find(i => i.tab === 'dreams-admin');
        expect(item).toBeDefined();
        expect(item?.label).toBe('Dreams');
        expect(item?.id).toBe('dreams-admin-toggle');
    });

    it('dreams-admin entry comes after skills entry (Knowledge group ordering)', () => {
        const skillsIdx = ALL_TOOL_NAV_ITEMS.findIndex(i => i.tab === 'skills');
        const dreamsIdx = ALL_TOOL_NAV_ITEMS.findIndex(i => i.tab === 'dreams-admin');
        expect(skillsIdx).toBeGreaterThanOrEqual(0);
        expect(dreamsIdx).toBeGreaterThanOrEqual(0);
        expect(skillsIdx).toBeLessThan(dreamsIdx);
    });

    it('includes all expected tool tabs', () => {
        const tabs = ALL_TOOL_NAV_ITEMS.map(i => i.tab);
        expect(tabs).not.toContain('memory');
        expect(tabs).toContain('skills');
        expect(tabs).toContain('dreams-admin');
        expect(tabs).toContain('stats');
        expect(tabs).toContain('logs');
        expect(tabs).toContain('servers');
    });
});
