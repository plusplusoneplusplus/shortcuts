/**
 * Tests for Router pure-function helpers — tabFromHash, parseProcessDeepLink
 * and friends.
 *
 * The Router component itself drives complex AppContext + QueueContext mutations;
 * those reducer tests live in context/AppContext.test.tsx and context/QueueContext.test.tsx.
 */

import { describe, it, expect } from 'vitest';
import {
    tabFromHash,
    parseProcessDeepLink,
    parseSettingsSection,
    VALID_REPO_SUB_TABS,
    VALID_SETTINGS_SECTIONS,
    parseAdminSubTab,
} from '../src/react/layout/Router';
import {
    SETTINGS_SECTION_VALUES,
    REPO_SUB_TAB_VALUES,
} from '../src/react/types/dashboard';

// ── tabFromHash ───────────────────────────────────────────────────────────────

describe('tabFromHash', () => {
    it('returns null for #processes (no longer routed)', () => {
        expect(tabFromHash('#processes')).toBeNull();
    });

    it('returns null for #processes/abc123 (no longer routed)', () => {
        expect(tabFromHash('#processes/abc123')).toBeNull();
    });

    it('returns null for legacy #process (no longer routed)', () => {
        expect(tabFromHash('#process')).toBeNull();
    });

    it('returns null for legacy #session (no longer routed)', () => {
        expect(tabFromHash('#session')).toBeNull();
    });

    it('returns "repos" for #repos', () => {
        expect(tabFromHash('#repos')).toBe('repos');
    });

    it('returns "repos" for #repos/myid/git', () => {
        expect(tabFromHash('#repos/myid/git')).toBe('repos');
    });

    it('returns "repos" for legacy #tasks', () => {
        expect(tabFromHash('#tasks')).toBe('repos');
    });

    it('returns null for the retired #wiki route', () => {
        expect(tabFromHash('#wiki/myid/components')).toBe(null);
    });

    it('returns null for the removed #memory route', () => {
        expect(tabFromHash('#memory/entries')).toBe(null);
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

    it('returns null for #models (standalone models route removed)', () => {
        expect(tabFromHash('#models')).toBe(null);
    });
});

// ── parseProcessDeepLink ──────────────────────────────────────────────────────

describe('parseProcessDeepLink', () => {
    it('returns process id for #processes/abc123', () => {
        expect(parseProcessDeepLink('#processes/abc123')).toBe('abc123');
    });

    it('returns process id for #/processes/abc123', () => {
        expect(parseProcessDeepLink('#/processes/abc123')).toBe('abc123');
    });

    it('returns process id for #process/abc123 (legacy)', () => {
        expect(parseProcessDeepLink('#process/abc123')).toBe('abc123');
    });

    it('returns process id for #/process/abc123', () => {
        expect(parseProcessDeepLink('#/process/abc123')).toBe('abc123');
    });

    it('returns process id for #session/abc123 (legacy)', () => {
        expect(parseProcessDeepLink('#session/abc123')).toBe('abc123');
    });

    it('returns process id for #/session/abc123', () => {
        expect(parseProcessDeepLink('#/session/abc123')).toBe('abc123');
    });

    it('returns null for plain #processes (no id)', () => {
        expect(parseProcessDeepLink('#processes')).toBe(null);
    });

    it('URL-decodes special characters in the process id', () => {
        expect(parseProcessDeepLink('#processes/hello%20world')).toBe('hello world');
    });
});

// ── parseSettingsSection ──────────────────────────────────────────────────────

describe('parseSettingsSection', () => {
    it('returns "mcp" for #repos/r1/settings/mcp', () => {
        expect(parseSettingsSection('#repos/r1/settings/mcp')).toBe('mcp');
    });

    it('returns "skills" for #repos/r1/settings/skills', () => {
        expect(parseSettingsSection('#repos/r1/settings/skills')).toBe('skills');
    });

    it('returns default "info" for unknown section', () => {
        expect(parseSettingsSection('#repos/r1/settings/unknown')).toBe('info');
    });

    it('returns default "info" for removed repo display settings section', () => {
        expect(parseSettingsSection('#repos/r1/settings/display')).toBe('info');
    });

    it('returns default "info" for the removed memory settings section', () => {
        expect(parseSettingsSection('#repos/r1/settings/memory')).toBe('info');
    });

    // Regression: 'notes' was missing from VALID_SETTINGS_SECTIONS — the notes
    // settings page would always fall back to the default "info" panel.
    it('returns "notes" for #repos/r1/settings/notes', () => {
        expect(parseSettingsSection('#repos/r1/settings/notes')).toBe('notes');
    });
});

// ── VALID_REPO_SUB_TABS ───────────────────────────────────────────────────────

describe('VALID_REPO_SUB_TABS', () => {
    it('includes expected tabs', () => {
        expect(VALID_REPO_SUB_TABS.has('settings')).toBe(true);
        expect(VALID_REPO_SUB_TABS.has('git')).toBe(true);
        expect(VALID_REPO_SUB_TABS.has('tasks')).toBe(false);
        expect(VALID_REPO_SUB_TABS.has('templates')).toBe(false);
        expect(VALID_REPO_SUB_TABS.has('dreams')).toBe(true);
    });

    it('does not include removed tabs', () => {
        expect(VALID_REPO_SUB_TABS.has('info')).toBe(false);
        expect(VALID_REPO_SUB_TABS.has('copilot')).toBe(false);
    });

    it('is derived from REPO_SUB_TAB_VALUES — exact same members', () => {
        expect(VALID_REPO_SUB_TABS.size).toBe(REPO_SUB_TAB_VALUES.length);
        for (const v of REPO_SUB_TAB_VALUES) {
            expect(VALID_REPO_SUB_TABS.has(v)).toBe(true);
        }
    });
});

// ── VALID_SETTINGS_SECTIONS ───────────────────────────────────────────────────

describe('VALID_SETTINGS_SECTIONS', () => {
    // Regression: 'notes' was missing from the hand-rolled set while present in SettingsSection.
    it('includes "notes"', () => {
        expect(VALID_SETTINGS_SECTIONS.has('notes')).toBe(true);
    });

    it('does not include "display"', () => {
        expect(VALID_SETTINGS_SECTIONS.has('display')).toBe(false);
    });

    it('is derived from SETTINGS_SECTION_VALUES — exact same members', () => {
        expect(VALID_SETTINGS_SECTIONS.size).toBe(SETTINGS_SECTION_VALUES.length);
        for (const v of SETTINGS_SECTION_VALUES) {
            expect(VALID_SETTINGS_SECTIONS.has(v)).toBe(true);
        }
    });
});

// ── parseAdminSubTab ──────────────────────────────────────────────────────────

describe('parseAdminSubTab', () => {
    it('returns "data" for #admin/data', () => {
        expect(parseAdminSubTab('#admin/data')).toBe('data');
    });
});
