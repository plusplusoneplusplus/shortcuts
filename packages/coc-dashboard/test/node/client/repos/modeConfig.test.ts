/**
 * @vitest-environment node
 */
import { describe, it, expect } from 'vitest';
import { cycleMode, DEFAULT_CHAT_MODES, getVisibleChatModes, normalizeChatMode, WORKFLOW_REGISTRY } from '../../../../src/react/repos/modeConfig';
import type { ChatMode } from '../../../../src/react/repos/modeConfig';

describe('modeConfig', () => {
    describe('WORKFLOW_REGISTRY', () => {
        it('is the single source for supported chat modes and default visible modes', () => {
            expect(WORKFLOW_REGISTRY.map(entry => entry.mode)).toEqual(['ask', 'autopilot', 'ralph']);
            expect(DEFAULT_CHAT_MODES).toEqual(['ask', 'autopilot']);
        });
    });

    describe('getVisibleChatModes', () => {
        it('derives New Chat primary modes from registry surface and category metadata', () => {
            expect(getVisibleChatModes({
                surface: 'new-chat',
                category: 'primary',
                featureFlags: {},
            })).toEqual(['ask', 'autopilot']);
        });

        it('gates New Chat workflow modes by registry feature flags', () => {
            expect(getVisibleChatModes({
                surface: 'new-chat',
                category: 'workflow',
                featureFlags: {},
            })).toEqual([]);
            expect(getVisibleChatModes({
                surface: 'new-chat',
                category: 'workflow',
                featureFlags: { ralph: true },
            })).toEqual(['ralph']);
        });

        it('keeps workflow modes hidden from follow-up composers unless explicitly allowed', () => {
            expect(getVisibleChatModes({
                surface: 'follow-up',
                category: 'workflow',
                featureFlags: { ralph: true },
            })).toEqual([]);
            expect(getVisibleChatModes({
                surface: 'follow-up',
                category: 'workflow',
                featureFlags: { ralph: true },
                allowedModes: ['ask', 'ralph'],
            })).toEqual(['ralph']);
        });

        it('still requires feature flags when follow-up composers explicitly allow workflow modes', () => {
            expect(getVisibleChatModes({
                surface: 'follow-up',
                category: 'workflow',
                featureFlags: {},
                allowedModes: ['ask', 'ralph'],
            })).toEqual([]);
        });
    });

    describe('cycleMode', () => {
        it('cycles through visible default modes: ask → autopilot → ask', () => {
            expect(cycleMode('ask')).toBe('autopilot');
            expect(cycleMode('autopilot')).toBe('ask');
        });

        it('cycles within allowedModes when provided', () => {
            const allowed: ChatMode[] = ['ask', 'autopilot'];
            expect(cycleMode('ask', allowed)).toBe('autopilot');
            expect(cycleMode('autopilot', allowed)).toBe('ask');
        });

        it('cycles through currently visible modes including Ralph', () => {
            const allowed: ChatMode[] = ['ask', 'autopilot', 'ralph'];
            expect(cycleMode('ask', allowed)).toBe('autopilot');
            expect(cycleMode('autopilot', allowed)).toBe('ralph');
            expect(cycleMode('ralph', allowed)).toBe('ask');
        });

        it('handles single-mode allowedModes', () => {
            expect(cycleMode('ask', ['ask'])).toBe('ask');
        });
    });

    describe('normalizeChatMode', () => {
        it('normalizes legacy plan to ask', () => {
            expect(normalizeChatMode('plan')).toBe('ask');
        });

        it('shows the retired sentinel mode as ask', () => {
            expect(normalizeChatMode('sentinel')).toBe('ask');
        });
    });
});
