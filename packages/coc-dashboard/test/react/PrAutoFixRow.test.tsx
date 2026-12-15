/**
 * A PR auto-fix repair prompt the server wrote into the owner chat renders as
 * one short system row ("Auto-fix: merge conflict on #1623"), opening to the
 * exact prompt. Only the structured trigger source marks it; the same words
 * typed by a user stay a normal bubble.
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { relayItemFromTurn } from '../../src/react/features/chat/conversation/relayMessages';
import { prAutoFixLabel, readPrAutoFix } from '../../src/react/features/chat/conversation/prAutoFixRow';
import { ConversationTurnBubble } from '../../src/react/features/chat/conversation/ConversationTurnBubble';

afterEach(cleanup);

const CONFLICT_PROMPT = [
    'PR #1623 has a confirmed merge conflict. This existing-PR repair is explicitly authorized.',
    'Provider-qualified PR: ["github","github.com","o/r",1623]',
    'Inspect both sides and their commit history; preserve both sides\' intended behavior when merging the target into the source.',
].join('\n');
const CI_PROMPT = 'The CI for PR #1602 is failing. Please investigate and fix the failing CI checks.\n\nFailing checks:\n- build — https://ci.example/1';
const PR_URL = 'https://github.com/o/r/pull/1623';

function trigger(prAutoFix: unknown) {
    return { source: 'trigger', triggerId: 't1', deliveryId: 'd1', prAutoFix };
}

describe('auto-fix marker', () => {
    it('labels a conflict, a CI failure with its count, and a CI failure with no count', () => {
        expect(prAutoFixLabel({ kind: 'conflict', prNumber: '1623' })).toBe('Auto-fix: merge conflict on #1623');
        expect(prAutoFixLabel({ kind: 'ci', prNumber: '1602', failingChecks: 1 })).toBe('Auto-fix: 1 failing check on #1602');
        expect(prAutoFixLabel({ kind: 'ci', prNumber: '1602', failingChecks: 3 })).toBe('Auto-fix: 3 failing checks on #1602');
        expect(prAutoFixLabel({ kind: 'ci', prNumber: '1602', failingChecks: 0 })).toBe('Auto-fix: failing CI on #1602');
        expect(prAutoFixLabel({ kind: 'ci', prNumber: '1602' })).toBe('Auto-fix: failing CI on #1602');
    });

    it('reads only a trigger source with a well-formed marker', () => {
        expect(readPrAutoFix(trigger({ kind: 'conflict', prNumber: '1623', prUrl: PR_URL })))
            .toEqual({ kind: 'conflict', prNumber: '1623', prUrl: PR_URL });
        expect(readPrAutoFix({ source: 'cron', prAutoFix: { kind: 'ci', prNumber: '1' } })).toBeNull();
        expect(readPrAutoFix({ source: 'chat', prAutoFix: { kind: 'ci', prNumber: '1' } })).toBeNull();
        expect(readPrAutoFix(trigger({ kind: 'deploy', prNumber: '1' }))).toBeNull();
        expect(readPrAutoFix(trigger({ kind: 'ci' }))).toBeNull();
        expect(readPrAutoFix(trigger(undefined))).toBeNull();
        expect(readPrAutoFix(trigger({ kind: 'ci', prNumber: '1', prUrl: 'javascript:alert(1)' }))).toEqual({ kind: 'ci', prNumber: '1' });
        expect(readPrAutoFix(undefined)).toBeNull();
    });

    it('makes a relay item that keeps the exact prompt', () => {
        const item = relayItemFromTurn({ role: 'user', turnIndex: 7, content: CONFLICT_PROMPT,
            turnSource: trigger({ kind: 'conflict', prNumber: '1623', prUrl: PR_URL }) });
        expect(item).toEqual({
            key: 'turn-7', kind: 'autofix', verb: 'Auto-fix: merge conflict on',
            target: { orchestrator: false, title: '#1623', href: PR_URL }, content: CONFLICT_PROMPT,
        });
    });

    it('leaves a user who types the same prompt, or a plain trigger turn, as a bubble', () => {
        expect(relayItemFromTurn({ role: 'user', content: CONFLICT_PROMPT })).toBeNull();
        expect(relayItemFromTurn({ role: 'user', content: CONFLICT_PROMPT, turnSource: { source: 'trigger', triggerId: 't1' } })).toBeNull();
        expect(relayItemFromTurn({ role: 'assistant', content: CONFLICT_PROMPT, turnSource: trigger({ kind: 'conflict', prNumber: '1' }) })).toBeNull();
    });
});

describe('ConversationTurnBubble with a PR auto-fix turn', () => {
    function renderTurn(content: string, prAutoFix: unknown) {
        return render(<ConversationTurnBubble turn={{ role: 'user', content, timeline: [], turnIndex: 3,
            turnSource: trigger(prAutoFix) } as any} />);
    }

    it('shows a collapsed system row with the PR link, not a user bubble', () => {
        renderTurn(CONFLICT_PROMPT, { kind: 'conflict', prNumber: '1623', prUrl: PR_URL });
        expect(document.querySelector('.turn-bubble')).toBeNull();
        const summary = screen.getByTestId('relay-row-summary');
        expect(summary.textContent).toBe('Auto-fix: merge conflict on #1623');
        expect(summary.getAttribute('aria-expanded')).toBe('false');
        expect(screen.queryByTestId('relay-item-text')).toBeNull();
        expect(screen.getByTestId('relay-row').textContent).not.toContain('explicitly authorized');
        const link = screen.getByTestId('relay-pr-link') as HTMLAnchorElement;
        expect(link.href).toBe(PR_URL);
        expect(link.target).toBe('_blank');
        expect(link.rel).toContain('noopener');
        expect(summary.contains(link)).toBe(false);
        expect(screen.getByTestId('relay-pr-chip').querySelector('svg')).toBeNull();
    });

    it('opens to the whole prompt without a Show more clamp, and folds again', () => {
        renderTurn(CONFLICT_PROMPT, { kind: 'conflict', prNumber: '1623', prUrl: PR_URL });
        fireEvent.click(screen.getByTestId('relay-row-summary'));
        expect(screen.getByTestId('relay-row-summary').getAttribute('aria-expanded')).toBe('true');
        const text = screen.getByTestId('relay-item-text');
        expect(text.className).not.toContain('line-clamp');
        expect(text.textContent).toContain('explicitly authorized');
        expect(text.textContent).toContain('preserve both sides');
        expect(screen.queryByTestId('relay-show-more')).toBeNull();
        expect(screen.queryByTestId('relay-view-link')).toBeNull();
        fireEvent.click(screen.getByTestId('relay-row-summary'));
        expect(screen.queryByTestId('relay-item-text')).toBeNull();
    });

    it('names the failing count for a CI repair and omits the link when the PR URL is unknown', () => {
        renderTurn(CI_PROMPT, { kind: 'ci', prNumber: '1602', failingChecks: 1 });
        expect(screen.getByTestId('relay-row-summary').textContent).toBe('Auto-fix: 1 failing check on #1602');
        expect(screen.queryByTestId('relay-pr-link')).toBeNull();
    });

    it('keeps a typed lookalike as the user\'s own bubble', () => {
        render(<ConversationTurnBubble turn={{ role: 'user', content: CONFLICT_PROMPT, timeline: [], turnIndex: 3 } as any} />);
        expect(screen.queryByTestId('relay-row')).toBeNull();
        expect(document.body.textContent).toContain('explicitly authorized');
    });
});
