/**
 * Tests for Router pure-function helpers — tabFromHash and friends.
 *
 * The Router component itself drives complex AppContext + QueueContext mutations;
 * those reducer tests live in context/AppContext.test.tsx and context/QueueContext.test.tsx.
 */

import { describe, it, expect } from 'vitest';
import { tabFromHash, parseSettingsSection, parseAdminSubTab } from '../src/react/layout/Router';

// ── tabFromHash ───────────────────────────────────────────────────────────────

describe('tabFromHash', () => {
    it('returns "repos" for #repos', () => {
        expect(tabFromHash('#repos')).toBe('repos');
    });

    it('returns "repos" for #repos/myid/git', () => {
        expect(tabFromHash('#repos/myid/git')).toBe('repos');
    });

    it('returns "repos" for legacy #tasks', () => {
        expect(tabFromHash('#tasks')).toBe('repos');
    });

    it('returns null for unknown route #foobar', () => {
        expect(tabFromHash('#foobar')).toBe(null);
    });

    it('returns null for empty hash', () => {
        expect(tabFromHash('#')).toBe(null);
    });

    it('returns "admin" for #admin', () => {
        expect(tabFromHash('#admin')).toBe('admin');
    });
});

// ── parseSettingsSection ──────────────────────────────────────────────────────

describe('parseSettingsSection', () => {
    it('returns "mcp" for #repos/r1/settings/mcp', () => {
        expect(parseSettingsSection('#repos/r1/settings/mcp')).toBe('mcp');
    });

    it('returns default "info" for unknown section', () => {
        expect(parseSettingsSection('#repos/r1/settings/unknown')).toBe('info');
    });
});



// ── parseAdminSubTab ──────────────────────────────────────────────────────────

describe('parseAdminSubTab', () => {
    it('returns "data" for #admin/data', () => {
        expect(parseAdminSubTab('#admin/data')).toBe('data');
    });
});
