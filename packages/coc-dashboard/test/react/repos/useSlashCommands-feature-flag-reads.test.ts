/**
 * Regression guard: `useSlashCommands` must not read the dashboard config
 * while rendering.
 *
 * The hook is mounted by many surfaces that have nothing to do with slash
 * commands (Resolve Context, markdown editors, follow-up composers). When the
 * flag lookups moved into the hook body, every one of those suites started
 * throwing on mount because their `utils/config` mock only lists the exports
 * that surface actually uses. Reading the flags inside `parseAndExtract`
 * instead keeps mounting free of config access, so new flags stay additive.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useSlashCommands } from '../../../src/react/features/chat/hooks/useSlashCommands';
import type { SkillItem } from '../../../src/react/features/chat/SlashCommandMenu';

const { isCronEnabled } = vi.hoisted(() => ({
    isCronEnabled: vi.fn(() => true),
}));

vi.mock('../../../src/react/utils/config', () => ({ isCronEnabled }));

const skills: SkillItem[] = [
    { name: 'cron', description: 'Run a prompt on a recurring interval' },
    { name: 'canvas', description: 'Create or update a canvas' },
];

describe('useSlashCommands feature-flag reads', () => {
    beforeEach(() => {
        isCronEnabled.mockClear();
    });

    it('does not read the config module on mount', () => {
        renderHook(() => useSlashCommands(skills));

        expect(isCronEnabled).not.toHaveBeenCalled();
    });

    it('does not read the config module on re-render', () => {
        const { rerender } = renderHook(() => useSlashCommands(skills));
        rerender();

        expect(isCronEnabled).not.toHaveBeenCalled();
    });

    it('reads the flags when parsing submitted text', () => {
        const { result } = renderHook(() => useSlashCommands(skills));
        const parsed = result.current.parseAndExtract('/canvas build a dashboard');

        expect(isCronEnabled).toHaveBeenCalled();
        expect(parsed.skills).toContain('canvas');
    });

    it('prefers caller-supplied flags over the config module', () => {
        // Drop the `cron` skill too: otherwise `/cron` still matches as a
        // plain skill token and the meta-command filter is not what is measured.
        const withoutCron = skills.filter(skill => skill.name !== 'cron');
        const { result } = renderHook(() => useSlashCommands(withoutCron, { cronEnabled: false }));
        const parsed = result.current.parseAndExtract('/cron 5m check the build');

        expect(isCronEnabled).not.toHaveBeenCalled();
        expect(parsed.metaCommands).not.toContain('cron');
        expect(parsed.prompt).toBe('/cron 5m check the build');
    });
});
