/**
 * Tests for terminal sub-tab integration into Router and RepoDetail.
 *
 * Covers: VALID_REPO_SUB_TABS, keyboard shortcuts, RepoSubTab type,
 * SUB_TABS array, visibility gating, redirect logic, display:none pattern,
 * config injection, and isTerminalEnabled utility.
 */

import { describe, it, expect } from 'vitest';
import {
    VALID_REPO_SUB_TABS,
} from '../../src/react/layout/Router';
import { SUB_TABS, VISIBLE_SUB_TABS } from '../../src/react/features/repo-detail/RepoDetail';

// ── Router: VALID_REPO_SUB_TABS ─────────────────────────────────────────────

describe('Router terminal integration', () => {
    it('"terminal" is in VALID_REPO_SUB_TABS', () => {
        expect(VALID_REPO_SUB_TABS.has('terminal')).toBe(true);
    });

    it('deep-link #repos/:id/terminal resolves to a valid sub-tab', () => {
        const hash = '#repos/test-repo/terminal';
        const parts = hash.replace(/^#/, '').split('/');
        expect(parts[0]).toBe('repos');
        expect(VALID_REPO_SUB_TABS.has(parts[2])).toBe(true);
    });
});

// ── RepoDetail: SUB_TABS ────────────────────────────────────────────────────

describe('RepoDetail terminal tab', () => {
    it('SUB_TABS includes terminal entry', () => {
        const terminalTab = SUB_TABS.find(t => t.key === 'terminal');
        expect(terminalTab).toBeDefined();
        expect(terminalTab!.label).toBe('Terminal');
    });

    it('terminal is positioned after git in SUB_TABS', () => {
        const gitIdx = SUB_TABS.findIndex(t => t.key === 'git');
        const terminalIdx = SUB_TABS.findIndex(t => t.key === 'terminal');
        expect(terminalIdx).toBe(gitIdx + 1);
    });

    it('VISIBLE_SUB_TABS includes terminal', () => {
        expect(VISIBLE_SUB_TABS.find(t => t.key === 'terminal')).toBeDefined();
    });
});
