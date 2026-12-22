/**
 * Tests for ModePillSelector — the segmented pill control used by the
 * redesigned chat input.
 */
/* @vitest-environment jsdom */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import {
    ModePillSelector,
    DEFAULT_MODE_PILL_OPTIONS,
    RALPH_MODE_PILL_OPTION,
} from '../../../src/react/features/chat/ModePillSelector';


describe('ModePillSelector', () => {
    it('renders one button per option using the default mode set', () => {
        render(
            <ModePillSelector
                options={DEFAULT_MODE_PILL_OPTIONS}
                value="ask"
                onChange={() => {}}
            />,
        );
        expect(screen.getByTestId('mode-pill-ask')).toBeTruthy();
        expect(screen.getByTestId('mode-pill-autopilot')).toBeTruthy();
        expect(screen.queryByTestId('mode-pill-plan')).toBeNull();
    });

    it('marks the current value with aria-checked="true"', () => {
        render(
            <ModePillSelector
                options={DEFAULT_MODE_PILL_OPTIONS}
                value="autopilot"
                onChange={() => {}}
            />,
        );
        expect(screen.getByTestId('mode-pill-autopilot').getAttribute('aria-checked')).toBe('true');
        expect(screen.getByTestId('mode-pill-ask').getAttribute('aria-checked')).toBe('false');
    });

    it('calls onChange with the clicked pill value', () => {
        const onChange = vi.fn();
        render(
            <ModePillSelector
                options={DEFAULT_MODE_PILL_OPTIONS}
                value="ask"
                onChange={onChange}
            />,
        );
        fireEvent.click(screen.getByTestId('mode-pill-autopilot'));
        expect(onChange).toHaveBeenCalledWith('autopilot');
    });

    it('renders labels without emoji prefix (clean text)', () => {
        render(
            <ModePillSelector
                options={DEFAULT_MODE_PILL_OPTIONS}
                value="ask"
                onChange={() => {}}
            />,
        );
        expect(screen.getByTestId('mode-pill-ask').textContent).toBe('Ask');
        expect(screen.getByTestId('mode-pill-autopilot').textContent).toBe('Autopilot');
    });

    it('exposes the radiogroup role on the container', () => {
        render(
            <ModePillSelector
                options={DEFAULT_MODE_PILL_OPTIONS}
                value="ask"
                onChange={() => {}}
            />,
        );
        const group = screen.getByRole('radiogroup');
        expect(group).toBeTruthy();
        expect(group.getAttribute('aria-label')).toBe('Chat mode');
    });

    // ── Compact density (matches OpenDesign chats.html .mode-opt) ─────────

    it('honours custom options (subset/order)', () => {
        const onChange = vi.fn();
        render(
            <ModePillSelector
                options={[
                    { value: 'autopilot', label: 'Auto', dotClass: 'bg-orange-500' },
                    { value: 'ask', label: 'Q&A', dotClass: 'bg-blue-500' },
                ]}
                value="autopilot"
                onChange={onChange}
            />,
        );
        const ids = Array.from(document.querySelectorAll('button[data-testid^="mode-pill-"]')).map(
            (el) => (el as HTMLElement).dataset.testid,
        );
        expect(ids).toEqual(['mode-pill-autopilot', 'mode-pill-ask']);
        expect(screen.queryByTestId('mode-pill-plan')).toBeNull();
        expect(screen.getByTestId('mode-pill-ask').textContent).toBe('Q&A');
    });

    it('renders workflow choices as a third segment inside the same selector', () => {
        render(
            <ModePillSelector
                options={DEFAULT_MODE_PILL_OPTIONS}
                workflowOptions={[RALPH_MODE_PILL_OPTION]}
                value="ask"
                onChange={() => {}}
            />,
        );

        const group = screen.getByTestId('mode-pill-selector');
        const workflowTrigger = screen.getByTestId('workflow-mode-trigger');
        expect(group.contains(workflowTrigger)).toBe(true);
        expect(workflowTrigger.textContent?.trim()).toBe('Workflow');
        expect(screen.queryByTestId('mode-pill-ralph')).toBeNull();
    });

    it('shows the active workflow mode label and dot on the workflow segment', () => {
        render(
            <ModePillSelector
                options={DEFAULT_MODE_PILL_OPTIONS}
                workflowOptions={[RALPH_MODE_PILL_OPTION]}
                value="ralph"
                onChange={() => {}}
            />,
        );

        const workflowTrigger = screen.getByTestId('workflow-mode-trigger');
        const workflowDot = workflowTrigger.querySelector('span[aria-hidden="true"]');
        expect(workflowTrigger.textContent?.trim()).toBe('Ralph');
        expect(workflowTrigger.getAttribute('data-active')).toBe('true');
        expect(workflowTrigger.getAttribute('data-selected-mode')).toBe('ralph');
        expect(workflowTrigger.className).toContain('shadow-[inset_0_0_0_1px_#d0d0d0]');
        expect(workflowDot?.className).toContain('bg-purple-500');
    });

    it('opens the workflow menu and changes to the selected workflow option', () => {
        const onChange = vi.fn();
        render(
            <ModePillSelector
                options={DEFAULT_MODE_PILL_OPTIONS}
                workflowOptions={[RALPH_MODE_PILL_OPTION]}
                value="ask"
                onChange={onChange}
            />,
        );

        fireEvent.click(screen.getByTestId('workflow-mode-trigger'));
        expect(screen.getByTestId('workflow-mode-option-ralph')).toBeTruthy();
        fireEvent.click(screen.getByTestId('workflow-mode-option-ralph'));
        expect(onChange).toHaveBeenCalledWith('ralph');
        expect(screen.queryByTestId('workflow-mode-menu')).toBeNull();
    });

    it('dismisses the workflow menu when clicking outside the dropdown', () => {
        render(
            <ModePillSelector
                options={DEFAULT_MODE_PILL_OPTIONS}
                workflowOptions={[RALPH_MODE_PILL_OPTION]}
                value="ask"
                onChange={() => {}}
            />,
        );

        fireEvent.click(screen.getByTestId('workflow-mode-trigger'));
        expect(screen.getByTestId('workflow-mode-menu')).toBeTruthy();

        fireEvent.mouseDown(document.body);
        expect(screen.queryByTestId('workflow-mode-menu')).toBeNull();
    });

    it('does not dismiss the workflow menu when clicking inside the dropdown', () => {
        render(
            <ModePillSelector
                options={DEFAULT_MODE_PILL_OPTIONS}
                workflowOptions={[RALPH_MODE_PILL_OPTION]}
                value="ask"
                onChange={() => {}}
            />,
        );

        fireEvent.click(screen.getByTestId('workflow-mode-trigger'));
        expect(screen.getByTestId('workflow-mode-menu')).toBeTruthy();

        fireEvent.mouseDown(screen.getByTestId('workflow-mode-menu'));
        expect(screen.getByTestId('workflow-mode-menu')).toBeTruthy();
    });
});
