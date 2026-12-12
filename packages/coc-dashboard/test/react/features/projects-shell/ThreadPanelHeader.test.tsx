/**
 * The header row of a thread opened in the Projects panel: one title (the
 * embedded chat hides its own header), the thread's state and pull requests,
 * back, and Esc back to the list.
 *
 * @vitest-environment jsdom
 */

import { describe, expect, it, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThreadPanelHeader, backOnEscape } from '../../../../src/react/features/projects-shell/ThreadPanelHeader';
import { prLabel } from '../../../../src/react/features/projects-shell/ProjectView';

afterEach(cleanup);

function renderHeader(onBack = vi.fn()) {
    render(<ThreadPanelHeader title="Build the login form" state="done" href="#repos/p/chats/t1" meta={null} onBack={onBack} prLabel={prLabel}
        pullRequests={[{ name: 'demo-a', url: 'https://github.com/o/r/pull/12' }]} />);
    return onBack;
}

describe('ThreadPanelHeader', () => {
    it('shows the title once, its state, its pull requests and the full-width link', () => {
        renderHeader();
        expect(screen.getByTestId('projects-panel-thread-title').textContent).toBe('Build the login form');
        expect(screen.getByText('Done')).toBeTruthy();
        expect(screen.getByTestId('projects-panel-thread-pr').textContent).toContain('#12');
        expect(screen.getByTestId('projects-panel-open-full').getAttribute('href')).toBe('#repos/p/chats/t1');
    });

    it('goes back from the back button', () => {
        const onBack = renderHeader();
        fireEvent.click(screen.getByTestId('projects-panel-back'));
        expect(onBack).toHaveBeenCalledTimes(1);
    });
});

describe('backOnEscape', () => {
    function press(target: Element, key = 'Escape') {
        const onBack = vi.fn();
        const event = { key, defaultPrevented: false, target, preventDefault: vi.fn() } as any;
        backOnEscape(event, onBack);
        return onBack;
    }

    it('goes back on Esc from the transcript', () => {
        const div = document.createElement('div');
        expect(press(div)).toHaveBeenCalledTimes(1);
    });

    it('leaves Esc to a field being typed in and ignores other keys', () => {
        const editor = document.createElement('div');
        editor.setAttribute('contenteditable', 'true');
        expect(press(editor)).not.toHaveBeenCalled();
        expect(press(document.createElement('textarea'))).not.toHaveBeenCalled();
        expect(press(document.createElement('div'), 'Enter')).not.toHaveBeenCalled();
    });
});
