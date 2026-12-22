/**
 * @vitest-environment node
 */
import { describe, it, expect } from 'vitest';
import { resolve } from 'path';
import { isChatMode, latestUserTurnMode, resolveLoadedTaskMode } from '../../../../src/react/features/chat/chatMode';
import { cycleMode, getVisibleChatModes } from '../../../../src/react/repos/modeConfig';

const FOLLOW_UP_INPUT_SOURCE = resolve(
    __dirname,
    '../../../../src/react/features/chat/FollowUpInputArea.tsx',
);

describe('latestUserTurnMode', () => {
    it('returns the newest user turn mode, skipping assistant and mode-less turns', () => {
        expect(latestUserTurnMode([
            { role: 'user', mode: 'ask' },
            { role: 'assistant' },
            { role: 'user', mode: 'autopilot' },
            { role: 'assistant', mode: 'ask' },
            { role: 'user' },
        ])).toBe('autopilot');
    });

    it('normalizes legacy modes and returns undefined without any', () => {
        expect(latestUserTurnMode([{ role: 'user', mode: 'plan' }])).toBe('ask');
        expect(latestUserTurnMode([{ role: 'user' }, { role: 'assistant' }])).toBeUndefined();
        expect(latestUserTurnMode(undefined)).toBeUndefined();
    });
});

describe('ChatDetail mode resolution', () => {
    it('normalizes legacy payload plan mode to ask for queued tasks', () => {
        expect(resolveLoadedTaskMode({
            payload: { mode: 'plan' },
            metadata: { mode: 'autopilot' },
        })).toBe('ask');
    });

    it('falls back to metadata mode for persisted conversations', () => {
        expect(resolveLoadedTaskMode({
            payload: {},
            metadata: { mode: 'autopilot' },
        })).toBe('autopilot');
    });

    it('supports ask mode from metadata', () => {
        expect(resolveLoadedTaskMode({
            metadata: { mode: 'ask' },
        })).toBe('ask');
    });

    it('loads a retired Sentinel chat as ask', () => {
        expect(resolveLoadedTaskMode({
            metadata: { mode: 'sentinel' },
        })).toBe('ask');
    });

    it('ignores unknown modes', () => {
        expect(resolveLoadedTaskMode({
            payload: { mode: 'unknown' },
            metadata: { mode: 'also-unknown' },
        })).toBeUndefined();
    });

    it('recognizes valid draft modes for draft priority', () => {
        expect(isChatMode('plan')).toBe(false);
        expect(isChatMode('autopilot')).toBe(true);
        expect(isChatMode('ask')).toBe(true);
        expect(isChatMode('unknown')).toBe(false);
    });
});

describe('restricted mode sets', () => {
    it('makes the pill click and Shift+Tab shortcut no-ops with one allowed mode', () => {
        expect(cycleMode('ask', ['ask'])).toBe('ask');
    });
});
