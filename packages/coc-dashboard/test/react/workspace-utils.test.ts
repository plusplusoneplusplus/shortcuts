/**
 * Covers resolveWorkspaceName.
 */

import { describe, it, expect } from 'vitest';
import { resolveWorkspaceName } from '../../src/react/utils/workspace';

describe('resolveWorkspaceName', () => {
    const workspaces = [
        { id: 'ws-abc123', name: 'my-project', rootPath: '/home/user/my-project' },
        { id: 'ws-def456', name: 'backend', rootPath: '/home/user/backend' },
    ];

    it('resolves workspace ID to name from workspaces array', () => {
        expect(resolveWorkspaceName('ws-abc123', null, workspaces)).toBe('my-project');
    });

    it('resolves second workspace correctly', () => {
        expect(resolveWorkspaceName('ws-def456', null, workspaces)).toBe('backend');
    });

    it('falls back to workspaceName when ID not found in workspaces', () => {
        expect(resolveWorkspaceName('ws-unknown', 'fallback-name', workspaces)).toBe('fallback-name');
    });

    it('falls back to raw ID when neither workspace match nor name provided', () => {
        expect(resolveWorkspaceName('ws-unknown', null, workspaces)).toBe('ws-unknown');
    });

    it('returns null when workspaceId is null', () => {
        expect(resolveWorkspaceName(null, 'some-name', workspaces)).toBeNull();
    });

    it('returns null when workspaceId is undefined', () => {
        expect(resolveWorkspaceName(undefined, 'some-name', workspaces)).toBeNull();
    });

    it('returns null when workspaceId is empty string', () => {
        expect(resolveWorkspaceName('', 'some-name', workspaces)).toBeNull();
    });

    it('works with empty workspaces array', () => {
        expect(resolveWorkspaceName('ws-abc123', 'fallback', [])).toBe('fallback');
    });

    it('prefers workspace array name over provided workspaceName', () => {
        expect(resolveWorkspaceName('ws-abc123', 'different-name', workspaces)).toBe('my-project');
    });

    it('handles workspace with empty name by falling back to workspaceName', () => {
        const wsWithEmptyName = [{ id: 'ws-empty', name: '', rootPath: '/tmp' }];
        expect(resolveWorkspaceName('ws-empty', 'fallback', wsWithEmptyName)).toBe('fallback');
    });
});

