import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ServerRuntimePanel, type ServerRuntimePanelProps } from '../../../src/react/admin/ServerRuntimePanel';

function show(overrides: Partial<ServerRuntimePanelProps> = {}) {
    render(<ServerRuntimePanel
        config={{}} resolved={{}} versionInfo={{ version: '8.7.6-dev', commit: 'abc123def' }}
        isDesktop sources={{}} isDefaultValue={() => false} serverName="" serverNameDirty={false}
        serverNameSaving={false} setServerName={vi.fn()} handleSaveServerName={vi.fn()}
        restarting={false} restartStatus="" handleRestart={vi.fn()} {...overrides}
    />);
}

describe('Admin running versions', () => {
    it('labels server and desktop versions separately, retaining the development commit', () => {
        show({ desktopVersion: '9.0.0' });
        const server = screen.getByText('Server version').closest('.ar-row');
        const desktop = screen.getByText('Desktop app version').closest('.ar-row');
        expect(server?.textContent).toContain('8.7.6-dev');
        expect(server?.textContent).toContain('abc123d');
        expect(desktop?.textContent).toContain('9.0.0');
        expect(desktop?.textContent).not.toContain('8.7.6');
    });

    it('does not present an unavailable server as the desktop release', () => {
        show({ versionInfo: null, versionError: 'Server offline', desktopVersion: '9.0.0' });
        expect(screen.getByText('Unavailable').getAttribute('title')).toBe('Server offline');
        expect(screen.queryByText('8.7.6-dev')).toBeNull();
    });
});
