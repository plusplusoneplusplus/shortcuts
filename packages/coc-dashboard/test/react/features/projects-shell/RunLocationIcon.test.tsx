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
