/**
 * @vitest-environment jsdom
 * Tests for AgentSelectorChip — rendering, provider selection, disabled state.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AgentSelectorChip } from '../../../../src/react/features/chat/AgentSelectorChip';
import { FloatingDialog } from '../../../../src/react/ui/FloatingDialog';
import type { AgentProviderStatus } from '@plusplusoneplusplus/coc-shared/coc';

const COPILOT: AgentProviderStatus = {
    id: 'copilot',
    label: 'Copilot',
    enabled: true,
    available: true,
    locked: true,
};

const CODEX_ENABLED: AgentProviderStatus = {
    id: 'codex',
    label: 'Codex',
    enabled: true,
    available: true,
};

const AUTO = {
    id: 'auto',
    label: 'Auto',
    enabled: true,
    available: true,
} as const;

const CODEX_DISABLED: AgentProviderStatus = {
    id: 'codex',
    label: 'Codex',
    enabled: false,
    available: false,
};

const CODEX_UNAVAILABLE: AgentProviderStatus = {
    id: 'codex',
    label: 'Codex',
    enabled: true,
    available: false,
    reason: 'Codex SDK is not installed.',
};

describe('AgentSelectorChip', () => {
    afterEach(() => vi.restoreAllMocks());

    describe('anchored menu', () => {
        function openAt(top: number, left = 100, height = 120, placement?: 'up' | 'down') {
            let triggerTop = top;
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
                return this.getAttribute('role') === 'listbox'
                    ? new DOMRect(0, 0, 140, height) : new DOMRect(left, triggerTop, 80, 22);
            });
            render(<div style={{ overflow: 'hidden', transform: 'translateX(0)' }}>
                <AgentSelectorChip providers={[COPILOT, CODEX_ENABLED]} loading={false}
                    selected="copilot" onChange={vi.fn()} menuPlacement={placement} />
            </div>);
            fireEvent.click(screen.getByTestId('agent-selector-chip-btn'));
            return { menu: screen.getByTestId('agent-selector-menu'), move: (value: number) => { triggerTop = value; } };
        }

        it('retains upward composer placement and escapes clipping/stacking ancestors', () => {
            const { menu } = openAt(400);
            expect(menu.parentElement).toBe(document.body);
            expect(menu).toHaveStyle({ position: 'fixed', top: '276px', left: '100px' });
        });

        it('opens inline controls below, left-aligned to the trigger', () => {
            expect(openAt(400, 100, 120, 'down').menu).toHaveStyle({ top: '426px', left: '100px' });
        });

        it('flips near the bottom and clamps at the right edge', () => {
            expect(openAt(700, 950, 120, 'down').menu).toHaveStyle({ top: '576px', left: '876px' });
        });

        it('limits oversized menus to the room beside the trigger without covering it', () => {
            const { menu } = openAt(400, 100, 900, 'down');
            expect(menu).toHaveStyle({ top: '8px', maxHeight: '388px' });
            expect(menu.className).toContain('overflow-y-auto');
        });

        it('tracks ancestor scrolling and viewport resizing while open', () => {
            const { menu, move } = openAt(400, 100, 120, 'down');
            move(450);
            fireEvent.scroll(screen.getByTestId('agent-selector-chip-container'));
            expect(menu).toHaveStyle({ top: '476px' });
            move(700);
            fireEvent(window, new Event('resize'));
            expect(menu).toHaveStyle({ top: '576px' });
        });

        it('stacks the portaled menu above the floating dialog that hosts the chip', () => {
            render(<FloatingDialog open onClose={vi.fn()} title="Run Skill">
                <AgentSelectorChip providers={[COPILOT, CODEX_ENABLED]} loading={false}
                    selected="copilot" onChange={vi.fn()} menuPlacement="down" />
            </FloatingDialog>);
            fireEvent.click(screen.getByTestId('agent-selector-chip-btn'));
            const zIndex = (el: HTMLElement) => Number(/\bz-\[(\d+)\]/.exec(el.className)?.[1]);
            const dialogZ = zIndex(screen.getByTestId('floating-dialog-panel'));
            expect(dialogZ).toBeGreaterThan(0);
            expect(zIndex(screen.getByTestId('agent-selector-menu'))).toBeGreaterThan(dialogZ);
        });

        it('keeps portal option clicks inside and dismisses outside clicks', () => {
            const { menu } = openAt(400);
            fireEvent.mouseDown(screen.getByTestId('agent-option-codex'));
            expect(menu).toBeInTheDocument();
            fireEvent.mouseDown(document.body);
            expect(screen.queryByRole('listbox')).toBeNull();
        });

        it('supports keyboard navigation, disabled options, selection and Escape focus return', async () => {
            const user = userEvent.setup();
            const onChange = vi.fn();
            render(<AgentSelectorChip providers={[COPILOT, CODEX_DISABLED, AUTO]} loading={false}
                selected="copilot" onChange={onChange} />);
            const trigger = screen.getByTestId('agent-selector-chip-btn');
            trigger.focus();
            await user.keyboard('{ArrowDown}{ArrowDown}');
            expect(screen.getByTestId('agent-option-auto')).toHaveFocus();
            await user.keyboard('{Enter}');
            expect(onChange).toHaveBeenCalledWith('auto');
            expect(trigger).toHaveFocus();
            await user.keyboard('{ArrowDown}{End}{Home}{Escape}');
            expect(screen.queryByRole('listbox')).toBeNull();
            expect(trigger).toHaveFocus();
            expect(trigger).toHaveAttribute('aria-expanded', 'false');
        });

        it.each([false, true])('Tab follows inline control order (shift=%s)', async shift => {
            const user = userEvent.setup();
            vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([new DOMRect(0, 0, 80, 22)] as unknown as DOMRectList);
            render(<>
                <button>Previous control</button>
                <AgentSelectorChip providers={[COPILOT, CODEX_ENABLED]} loading={false}
                    selected="copilot" onChange={vi.fn()} />
                <button>Next control</button>
            </>);
            screen.getByTestId('agent-selector-chip-btn').focus();
            await user.keyboard(shift ? '{ArrowDown}{Shift>}{Tab}{/Shift}' : '{ArrowDown}{Tab}');
            expect(screen.getByRole('button', { name: shift ? 'Previous control' : 'Next control' })).toHaveFocus();
            expect(screen.queryByRole('listbox')).toBeNull();
        });
    });

    describe('chip button display', () => {
        it('shows Copilot when selected is copilot', () => {
            render(
                <AgentSelectorChip
                    providers={[COPILOT, CODEX_ENABLED]}
                    loading={false}
                    selected="copilot"
                    onChange={vi.fn()}
                />
            );
            const btn = screen.getByTestId('agent-selector-chip-btn');
            expect(btn.textContent).toContain('Copilot');
        });

        it('shows Codex when selected is codex', () => {
            render(
                <AgentSelectorChip
                    providers={[COPILOT, CODEX_ENABLED]}
                    loading={false}
                    selected="codex"
                    onChange={vi.fn()}
                />
            );
            const btn = screen.getByTestId('agent-selector-chip-btn');
            expect(btn.textContent).toContain('Codex');
        });

        it('shows Auto when selected is auto', () => {
            render(
                <AgentSelectorChip
                    providers={[AUTO, COPILOT, CODEX_ENABLED]}
                    loading={false}
                    selected="auto"
                    onChange={vi.fn()}
                />
            );
            const btn = screen.getByTestId('agent-selector-chip-btn');
            expect(btn.textContent).toContain('Auto');
        });

        it('is disabled when loading', () => {
            render(
                <AgentSelectorChip
                    providers={[COPILOT]}
                    loading={true}
                    selected="copilot"
                    onChange={vi.fn()}
                />
            );
            const btn = screen.getByTestId('agent-selector-chip-btn');
            expect(btn).toBeDisabled();
        });

        it('is disabled when disabled prop is set', () => {
            render(
                <AgentSelectorChip
                    providers={[COPILOT, CODEX_ENABLED]}
                    loading={false}
                    selected="copilot"
                    onChange={vi.fn()}
                    disabled={true}
                />
            );
            const btn = screen.getByTestId('agent-selector-chip-btn');
            expect(btn).toBeDisabled();
        });

        it('uses icon-only sizing below sm when mobile tap target mode is enabled', () => {
            render(
                <AgentSelectorChip
                    providers={[COPILOT, CODEX_ENABLED]}
                    loading={false}
                    selected="copilot"
                    onChange={vi.fn()}
                    mobileTapTarget
                />
            );

            const btn = screen.getByTestId('agent-selector-chip-btn');
            const tokens = btn.className.split(/\s+/);
            expect(tokens).toContain('h-8');
            expect(tokens).toContain('w-8');
            expect(tokens).toContain('justify-center');
            expect(tokens).toContain('sm:w-auto');
            expect(tokens).toContain('sm:px-2');
            expect(btn.getAttribute('aria-label')).toContain('Agent: Copilot');
            const label = btn.querySelector('span.font-mono') as HTMLElement;
            expect(label.className).toContain('hidden');
            expect(label.className).toContain('sm:inline');
        });

        it('drops the label entirely when iconOnly is set, keeping the accessible name', () => {
            render(
                <AgentSelectorChip
                    providers={[COPILOT, CODEX_ENABLED]}
                    loading={false}
                    selected="copilot"
                    onChange={vi.fn()}
                    iconOnly
                />
            );

            const btn = screen.getByTestId('agent-selector-chip-btn');
            expect(screen.queryByTestId('agent-selector-chip-label')).toBeNull();
            expect(btn.textContent).not.toContain('Copilot');
            expect(btn.getAttribute('aria-label')).toContain('Agent: Copilot');
        });

        it('renders the label by default (iconOnly unset)', () => {
            render(
                <AgentSelectorChip
                    providers={[COPILOT, CODEX_ENABLED]}
                    loading={false}
                    selected="copilot"
                    onChange={vi.fn()}
                />
            );
            expect(screen.getByTestId('agent-selector-chip-label').textContent).toBe('Copilot');
        });
    });

    describe('dropdown menu', () => {
        it('opens menu on click', () => {
            render(
                <AgentSelectorChip
                    providers={[COPILOT, CODEX_ENABLED]}
                    loading={false}
                    selected="copilot"
                    onChange={vi.fn()}
                />
            );
            expect(screen.queryByTestId('agent-selector-menu')).toBeNull();
            fireEvent.click(screen.getByTestId('agent-selector-chip-btn'));
            expect(screen.getByTestId('agent-selector-menu')).toBeTruthy();
        });

        it('shows provider options in menu', () => {
            render(
                <AgentSelectorChip
                    providers={[AUTO, COPILOT, CODEX_ENABLED]}
                    loading={false}
                    selected="copilot"
                    onChange={vi.fn()}
                />
            );
            fireEvent.click(screen.getByTestId('agent-selector-chip-btn'));
            expect(screen.getByTestId('agent-option-auto')).toBeTruthy();
            expect(screen.getByTestId('agent-option-copilot')).toBeTruthy();
            expect(screen.getByTestId('agent-option-codex')).toBeTruthy();
        });

        it('calls onChange when a provider option is clicked', () => {
            const onChange = vi.fn();
            render(
                <AgentSelectorChip
                    providers={[COPILOT, CODEX_ENABLED]}
                    loading={false}
                    selected="copilot"
                    onChange={onChange}
                />
            );
            fireEvent.click(screen.getByTestId('agent-selector-chip-btn'));
            fireEvent.click(screen.getByTestId('agent-option-codex'));
            expect(onChange).toHaveBeenCalledWith('codex');
        });

        it('calls onChange when Auto is clicked', () => {
            const onChange = vi.fn();
            render(
                <AgentSelectorChip
                    providers={[AUTO, COPILOT, CODEX_ENABLED]}
                    loading={false}
                    selected="copilot"
                    onChange={onChange}
                />
            );
            fireEvent.click(screen.getByTestId('agent-selector-chip-btn'));
            fireEvent.click(screen.getByTestId('agent-option-auto'));
            expect(onChange).toHaveBeenCalledWith('auto');
        });

        it('closes menu after selecting a provider', () => {
            render(
                <AgentSelectorChip
                    providers={[COPILOT, CODEX_ENABLED]}
                    loading={false}
                    selected="copilot"
                    onChange={vi.fn()}
                />
            );
            fireEvent.click(screen.getByTestId('agent-selector-chip-btn'));
            fireEvent.click(screen.getByTestId('agent-option-codex'));
            expect(screen.queryByTestId('agent-selector-menu')).toBeNull();
        });
    });

    describe('disabled/unavailable Codex', () => {
        it('Codex option is disabled when codex.enabled=false', () => {
            render(
                <AgentSelectorChip
                    providers={[COPILOT, CODEX_DISABLED]}
                    loading={false}
                    selected="copilot"
                    onChange={vi.fn()}
                />
            );
            fireEvent.click(screen.getByTestId('agent-selector-chip-btn'));
            const codexOption = screen.getByTestId('agent-option-codex');
            expect(codexOption).toBeDisabled();
        });

        it('Codex option is disabled when unavailable', () => {
            render(
                <AgentSelectorChip
                    providers={[COPILOT, CODEX_UNAVAILABLE]}
                    loading={false}
                    selected="copilot"
                    onChange={vi.fn()}
                />
            );
            fireEvent.click(screen.getByTestId('agent-selector-chip-btn'));
            const codexOption = screen.getByTestId('agent-option-codex');
            expect(codexOption).toBeDisabled();
        });

        it('exposes the reason via the title tooltip (no inline subtitle) for unavailable Codex', () => {
            render(
                <AgentSelectorChip
                    providers={[COPILOT, CODEX_UNAVAILABLE]}
                    loading={false}
                    selected="copilot"
                    onChange={vi.fn()}
                />
            );
            fireEvent.click(screen.getByTestId('agent-selector-chip-btn'));
            const codexOption = screen.getByTestId('agent-option-codex');
            // Reason lives on the tooltip, not in the inline label — keeps the
            // menu compact while preserving discoverability on hover.
            expect(codexOption.getAttribute('title')).toContain('SDK is not installed');
            expect(codexOption.textContent).not.toContain('SDK is not installed');
            expect(codexOption.textContent).not.toContain('Disabled by admin');
        });

        it('falls back to a "disabled by admin" title when no reason is supplied', () => {
            render(
                <AgentSelectorChip
                    providers={[COPILOT, CODEX_DISABLED]}
                    loading={false}
                    selected="copilot"
                    onChange={vi.fn()}
                />
            );
            fireEvent.click(screen.getByTestId('agent-selector-chip-btn'));
            const codexOption = screen.getByTestId('agent-option-codex');
            expect(codexOption.getAttribute('title')).toContain('disabled by admin');
            expect(codexOption.textContent).not.toContain('Disabled by admin');
        });

        it('does not call onChange when clicking disabled Codex option', () => {
            const onChange = vi.fn();
            render(
                <AgentSelectorChip
                    providers={[COPILOT, CODEX_DISABLED]}
                    loading={false}
                    selected="copilot"
                    onChange={onChange}
                />
            );
            fireEvent.click(screen.getByTestId('agent-selector-chip-btn'));
            const codexOption = screen.getByTestId('agent-option-codex');
            // Clicking a disabled button does not fire onChange
            fireEvent.click(codexOption);
            expect(onChange).not.toHaveBeenCalled();
        });
    });

    describe('selected indicator', () => {
        it('checkmark is visible for selected provider in menu', () => {
            const { container } = render(
                <AgentSelectorChip
                    providers={[COPILOT, CODEX_ENABLED]}
                    loading={false}
                    selected="codex"
                    onChange={vi.fn()}
                />
            );
            fireEvent.click(screen.getByTestId('agent-selector-chip-btn'));
            // The codex option should have aria-selected=true
            const codexOption = screen.getByTestId('agent-option-codex');
            expect(codexOption.getAttribute('aria-selected')).toBe('true');
            // Copilot should not be selected
            const copilotOption = screen.getByTestId('agent-option-copilot');
            expect(copilotOption.getAttribute('aria-selected')).toBe('false');
        });
    });

    describe('hover tip', () => {
        it('names the provider and its model when the icon-only chip is hovered', async () => {
            render(<AgentSelectorChip providers={[COPILOT, CODEX_ENABLED]} loading={false}
                selected="codex" onChange={vi.fn()} iconOnly model="gpt-5.5" />);
            expect(screen.getByTestId('agent-selector-chip-btn').hasAttribute('title')).toBe(false);

            fireEvent.mouseEnter(screen.getByTestId('agent-selector-chip-container'));
            const tip = await screen.findByTestId('agent-selector-hover-tip');
            expect(tip.getAttribute('role')).toBe('tooltip');
            expect(screen.getByTestId('hover-tip-heading').textContent).toBe('Codex');
            expect(screen.getAllByTestId('hover-tip-line').map(l => l.textContent))
                .toEqual(['Model: gpt-5.5', 'Click to switch provider']);
            expect(screen.getByTestId('agent-selector-chip-btn').getAttribute('aria-describedby')).toBe(tip.id);

            fireEvent.mouseLeave(screen.getByTestId('agent-selector-chip-container'));
            expect(screen.queryByTestId('agent-selector-hover-tip')).toBeNull();
        });

        it('shows the lock reason for a disabled chip and skips a missing model', async () => {
            render(<AgentSelectorChip providers={[COPILOT, CODEX_ENABLED]} loading={false}
                selected="codex" onChange={vi.fn()} iconOnly disabled disabledReason="locked to this conversation" />);

            fireEvent.mouseEnter(screen.getByTestId('agent-selector-chip-container'));
            await screen.findByTestId('agent-selector-hover-tip');
            expect(screen.getAllByTestId('hover-tip-line').map(l => l.textContent))
                .toEqual(['Locked: locked to this conversation']);
        });

        it('uses the provider list label for providers without a built-in name', async () => {
            render(<AgentSelectorChip
                providers={[COPILOT, { id: 'opencode', label: 'OpenCode', enabled: true, available: true }]}
                loading={false} selected="opencode" onChange={vi.fn()} iconOnly />);
            expect(screen.getByTestId('agent-selector-chip-btn').getAttribute('aria-label')).toBe('Agent: OpenCode (click to switch)');
            fireEvent.mouseEnter(screen.getByTestId('agent-selector-chip-container'));
            await screen.findByTestId('agent-selector-hover-tip');
            expect(screen.getByTestId('hover-tip-heading').textContent).toBe('OpenCode');
        });

        it('closes when the provider menu opens', async () => {
            render(<AgentSelectorChip providers={[COPILOT, CODEX_ENABLED]} loading={false}
                selected="codex" onChange={vi.fn()} iconOnly model="gpt-5.5" />);
            fireEvent.mouseEnter(screen.getByTestId('agent-selector-chip-container'));
            await screen.findByTestId('agent-selector-hover-tip');
            fireEvent.click(screen.getByTestId('agent-selector-chip-btn'));
            expect(screen.getByTestId('agent-selector-menu')).toBeTruthy();
            expect(screen.queryByTestId('agent-selector-hover-tip')).toBeNull();
        });
    });
});
