/**
 * @vitest-environment jsdom
 * Tests for ProviderBadge — rendering for copilot, codex, and claude metadata.
 *
 * `data-provider` attribute + `Agent: <Label>` title are stable for tests
 * and tooling.
 */
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import {
    ProviderBadge,
    getProviderAvatarClasses,
    getProviderDotClasses,
    getTaskChatProvider,
    getTaskProviderBadgeProvider,
    isTaskAutoProviderPending,
} from '../../../../src/react/features/chat/ProviderBadge';

describe('ProviderBadge', () => {
    describe('rendering', () => {
        it('renders "Claude" label for claude provider', () => {
            render(<ProviderBadge provider="claude" />);
            const badge = screen.getByTestId('provider-badge');
            expect(badge.textContent).toBe('Claude');
            expect(badge.getAttribute('data-provider')).toBe('claude');
        });

        it('renders "Auto (pending)" label for pending auto resolution', () => {
            render(<ProviderBadge provider="auto-pending" />);
            const badge = screen.getByTestId('provider-badge');
            expect(badge.textContent).toBe('Auto (pending)');
            expect(badge.getAttribute('data-provider')).toBe('auto-pending');
            expect(badge.getAttribute('title')).toBe('Agent: Auto (pending)');
        });

        it('has title attribute with provider name for claude', () => {
            render(<ProviderBadge provider="claude" />);
            expect(screen.getByTestId('provider-badge').getAttribute('title')).toBe('Agent: Claude');
        });
    });
});

describe('getProviderAvatarClasses', () => {
    it('falls back to the copilot palette for undefined provider', () => {
        const classes = getProviderAvatarClasses(undefined);
        // Must equal the copilot palette so the legacy avatar look is
        // preserved when a chat has no provider metadata.
        expect(classes).toBe(getProviderAvatarClasses('copilot'));
    });
});

describe('getProviderDotClasses', () => {
    it('falls back to the copilot dot palette for undefined provider', () => {
        expect(getProviderDotClasses(undefined)).toBe(getProviderDotClasses('copilot'));
    });

    it('falls back to the copilot dot palette for unknown runtime provider values', () => {
        expect(getProviderDotClasses('future-provider' as any)).toBe(getProviderDotClasses('copilot'));
    });
});

describe('getTaskChatProvider', () => {
    it.each(['copilot', 'codex', 'claude', 'freehand'])(
        'prefers the active %s binding over the original provider',
        provider => {
            const task = {
                activeProviderSession: { provider, segmentId: 'current', firstTurnIndex: 2 },
                provider: 'codex',
                metadata: { provider: 'codex' },
                payload: { provider: 'codex' },
            };
            expect(getTaskChatProvider(task)).toBe(provider);
            expect(getTaskProviderBadgeProvider(task)).toBe(provider);
        },
    );

    it('preserves the existing fallback for an invalid active binding', () => {
        expect(getTaskChatProvider({
            activeProviderSession: { provider: 'unknown' },
            metadata: { provider: 'claude' },
        })).toBe('claude');
    });

    it('prefers the top-level task provider', () => {
        expect(getTaskChatProvider({
            provider: 'claude',
            metadata: { provider: 'codex' },
            payload: { provider: 'copilot' },
        })).toBe('claude');
    });

    it('falls back to metadata provider and then payload provider', () => {
        expect(getTaskChatProvider({ metadata: { provider: 'codex' } })).toBe('codex');
        expect(getTaskChatProvider({ payload: { provider: 'claude' } })).toBe('claude');
    });

    it('falls back to the execution-time auto routing provider in metadata', () => {
        expect(getTaskChatProvider({
            metadata: { autoProviderRouting: { requested: true, provider: 'claude' } },
        })).toBe('claude');
    });

    it('returns undefined for missing or unknown provider values', () => {
        expect(getTaskChatProvider({})).toBeUndefined();
        expect(getTaskChatProvider({ provider: 'future-provider' })).toBeUndefined();
    });

    it('identifies queued auto tasks as pending only before a concrete provider is assigned', () => {
        const queuedAutoTask = {
            status: 'queued',
            payload: { context: { autoProviderRouting: { requested: true } } },
        };
        expect(isTaskAutoProviderPending(queuedAutoTask)).toBe(true);
        expect(getTaskProviderBadgeProvider(queuedAutoTask)).toBe('auto-pending');

        const resolvedAutoTask = {
            metadata: {
                provider: 'codex',
                autoProviderRouting: { requested: true, provider: 'codex' },
            },
            payload: { context: { autoProviderRouting: { requested: true } } },
        };
        expect(isTaskAutoProviderPending(resolvedAutoTask)).toBe(false);
        expect(getTaskProviderBadgeProvider(resolvedAutoTask)).toBe('codex');
    });
});
