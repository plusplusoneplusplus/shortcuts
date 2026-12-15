import { SandboxState } from '@plusplusoneplusplus/coc-api';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../../../src/react/utils/config', () => ({ getHostname: () => 'MBP' }));

import { RunLocationIcon, projectRunLocation, runLocationTip, sandboxRunLocation } from '../../../../src/react/features/projects-shell/RunLocationIcon';
import { ThreadList, type ThreadItem } from '../../../../src/react/features/projects-shell/ThreadList';

const remoteProject = { baseUrl: 'http://remote:4000', serverLabel: 'ubuntu-arm', serverId: 'srv' };

describe('run location model', () => {
    it('places a project folder chat on this computer or the owning server', () => {
        expect(projectRunLocation(null)).toEqual({ kind: 'local', machine: 'MBP' });
        expect(projectRunLocation({})).toEqual({ kind: 'local', machine: 'MBP' });
        expect(projectRunLocation(remoteProject)).toEqual({ kind: 'remote', machine: 'ubuntu-arm' });
    });

    it('places a sandbox chat on this computer, a remote, or the remote that owns the project', () => {
        expect(sandboxRunLocation(null, { serverId: 'local', branch: 'coc/a' })).toEqual({ kind: 'local-sandbox', machine: 'MBP', branch: 'coc/a' });
        expect(sandboxRunLocation(null, { serverId: 'srv2', serverLabel: 'Build box' })).toEqual({ kind: 'remote-sandbox', machine: 'Build box' });
        expect(sandboxRunLocation(null, { serverId: 'srv2' })).toEqual({ kind: 'remote-sandbox', machine: 'srv2' });
        // A "local" sandbox of a remote project is local to that remote.
        expect(sandboxRunLocation(remoteProject, { serverId: 'local' })).toEqual({ kind: 'remote-sandbox', machine: 'ubuntu-arm' });
    });

    it('names the machine and folder or sandbox in the tip', () => {
        expect(runLocationTip({ kind: 'local', machine: 'MBP' })).toEqual({ heading: 'Runs on this computer (MBP)', line: 'In the project folder' });
        expect(runLocationTip({ kind: 'local', machine: '' }).heading).toBe('Runs on this computer');
        expect(runLocationTip({ kind: 'local-sandbox', machine: 'MBP', branch: 'coc/x' })).toEqual({ heading: 'Runs on this computer (MBP)', line: 'In its own sandbox · coc/x' });
        expect(runLocationTip({ kind: 'remote', machine: 'ubuntu-arm' })).toEqual({ heading: 'Runs on ubuntu-arm', line: 'In the project folder' });
        expect(runLocationTip({ kind: 'remote-sandbox', machine: 'ubuntu-arm' })).toEqual({ heading: 'Runs on ubuntu-arm', line: 'In its own sandbox' });
    });

    it('marks a closed or deleted sandbox and names the branch that keeps the work', () => {
        expect(sandboxRunLocation(null, { serverId: 'srv2', serverLabel: 'ubuntu-arm', branch: 'coc/a', sandboxState: SandboxState.PARKED }))
            .toEqual({ kind: 'remote-sandbox', machine: 'ubuntu-arm', branch: 'coc/a', closed: 'parked' });
        expect(sandboxRunLocation(null, { serverId: 'local', sandboxState: SandboxState.REMOVED })).toEqual({ kind: 'local-sandbox', machine: 'MBP', closed: 'removed' });
        expect(sandboxRunLocation(null, { serverId: 'local', sandboxState: SandboxState.READY })).toEqual({ kind: 'local-sandbox', machine: 'MBP' });
        expect(runLocationTip({ kind: 'remote-sandbox', machine: 'ubuntu-arm', branch: 'coc/a', closed: 'parked' }).line).toBe('Sandbox closed; work kept on coc/a');
        expect(runLocationTip({ kind: 'remote-sandbox', machine: 'ubuntu-arm', closed: 'parked' }).line).toBe('Sandbox closed');
        expect(runLocationTip({ kind: 'local-sandbox', machine: 'MBP', branch: 'coc/a', closed: 'removed' }).line).toBe('Sandbox deleted; work was on coc/a');
    });
});

describe('RunLocationIcon', () => {
    it('labels the icon and shows the tip on hover', () => {
        vi.useFakeTimers();
        try {
            render(<RunLocationIcon location={{ kind: 'remote-sandbox', machine: 'ubuntu-arm', branch: 'coc/b' }} focusable />);
            const icon = screen.getByTestId('run-location-icon');
            expect(icon).toHaveAttribute('data-kind', 'remote-sandbox');
            expect(icon).toHaveAttribute('aria-label', 'Runs on ubuntu-arm. In its own sandbox · coc/b');
            expect(icon).toHaveAttribute('tabindex', '0');
            fireEvent.mouseEnter(icon.parentElement!);
            act(() => { vi.advanceTimersByTime(300); });
            expect(screen.getByTestId('run-location-tip')).toHaveTextContent('Runs on ubuntu-arm');
            expect(screen.getByTestId('run-location-tip')).toHaveTextContent('coc/b');
        } finally {
            vi.useRealTimers();
        }
    });

    it('keeps the card open while the pointer is over it, so its text can be selected', () => {
        vi.useFakeTimers();
        try {
            render(<RunLocationIcon location={{ kind: 'remote-sandbox', machine: 'ubuntu-arm', branch: 'coc/b' }} />);
            const trigger = screen.getByTestId('run-location-icon-hover');
            fireEvent.mouseEnter(trigger);
            act(() => { vi.advanceTimersByTime(300); });
            const card = screen.getByTestId('run-location-tip');
            expect(card).toHaveClass('select-text');
            // Leaving the icon for the card does not close it.
            fireEvent.mouseLeave(trigger);
            fireEvent.mouseEnter(card.parentElement!);
            act(() => { vi.advanceTimersByTime(1000); });
            expect(screen.getByTestId('run-location-tip')).toBeInTheDocument();
            // Leaving the card closes it.
            fireEvent.mouseLeave(card.parentElement!);
            act(() => { vi.advanceTimersByTime(200); });
            expect(screen.queryByTestId('run-location-tip')).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });

    it('copies the sandbox branch name', async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
        vi.useFakeTimers();
        try {
            render(<RunLocationIcon location={{ kind: 'local-sandbox', machine: 'MBP', branch: 'coc/fix-thing-9c2c' }} />);
            fireEvent.mouseEnter(screen.getByTestId('run-location-icon-hover'));
            act(() => { vi.advanceTimersByTime(300); });
            expect(screen.getByTestId('run-location-branch')).toHaveTextContent('coc/fix-thing-9c2c');
            await act(async () => { fireEvent.click(screen.getByTestId('run-location-copy-branch')); });
            expect(writeText).toHaveBeenCalledWith('coc/fix-thing-9c2c');
            expect(screen.getByTestId('run-location-copy-branch')).toHaveAttribute('aria-label', 'Copied branch name');
        } finally {
            vi.useRealTimers();
        }
    });

    it('draws a struck-through box for a closed sandbox, with the branch copyable in its card', () => {
        vi.useFakeTimers();
        try {
            render(<RunLocationIcon location={{ kind: 'remote-sandbox', machine: 'ubuntu-arm', branch: 'coc/a', closed: 'parked' }} />);
            const icon = screen.getByTestId('run-location-icon');
            expect(icon).toHaveAttribute('data-closed', 'parked');
            expect(icon).toHaveAttribute('aria-label', 'Runs on ubuntu-arm. Sandbox closed; work kept on coc/a');
            expect(icon.querySelector('path[d="M1.5 1.5 14.5 14.5"]')).not.toBeNull();
            fireEvent.mouseEnter(screen.getByTestId('run-location-icon-hover'));
            act(() => { vi.advanceTimersByTime(300); });
            expect(screen.getByTestId('run-location-tip')).toHaveTextContent('Sandbox closed; work kept on coc/a');
            expect(screen.getByTestId('run-location-branch')).toHaveTextContent('coc/a');
            expect(screen.getByTestId('run-location-copy-branch')).toBeInTheDocument();
        } finally {
            vi.useRealTimers();
        }
    });

    it('has no copy button without a branch', () => {
        vi.useFakeTimers();
        try {
            render(<RunLocationIcon location={{ kind: 'local', machine: 'MBP' }} />);
            fireEvent.mouseEnter(screen.getByTestId('run-location-icon-hover'));
            act(() => { vi.advanceTimersByTime(300); });
            expect(screen.getByTestId('run-location-tip')).toHaveTextContent('In the project folder');
            expect(screen.queryByTestId('run-location-copy-branch')).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('ThreadList rows', () => {
    it('show where each thread runs beside its time', () => {
        const items: ThreadItem[] = [
            { id: 'a', title: 'Local', subtitle: '', state: 'done', location: { kind: 'local', machine: 'MBP' } },
            { id: 'sandbox:b', linkId: 'b', title: 'Remote', subtitle: '', state: 'working', location: { kind: 'remote-sandbox', machine: 'ubuntu-arm' } },
        ];
        render(<ThreadList items={items} taskId={null} actions={{ onOpen: () => {} }} />);
        const icons = screen.getAllByTestId('projects-thread-location');
        expect(icons.map(i => i.getAttribute('data-kind')).sort()).toEqual(['local', 'remote-sandbox']);
        expect(icons.every(i => !i.hasAttribute('tabindex'))).toBe(true);
    });
});
