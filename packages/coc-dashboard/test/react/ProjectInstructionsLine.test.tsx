/**
 * Inline "Updated project instructions · New  Manage" row for the project
 * orchestrator's update_project_instructions tool call.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';
import {
    ChatUnreadTurnProvider,
    isProjectInstructionsUpdate,
    ProjectInstructionsLine,
    ProjectInstructionsOpenerProvider,
    projectInstructionsCleared,
} from '../../src/react/features/chat/conversation/tool-calls/ProjectInstructionsLine';

describe('isProjectInstructionsUpdate', () => {
    const call = (over: Record<string, unknown> = {}) => ({
        toolName: 'update_project_instructions', status: 'completed',
        result: JSON.stringify({ updated: true, length: 10 }), ...over,
    });

    it('accepts a finished call, also MCP-qualified', () => {
        expect(isProjectInstructionsUpdate(call())).toBe(true);
        expect(isProjectInstructionsUpdate(call({ toolName: 'mcp__coc__update_project_instructions' }))).toBe(true);
    });

    it('keeps running, failed and error-result calls as tool cards', () => {
        expect(isProjectInstructionsUpdate(call({ status: 'running' }))).toBe(false);
        expect(isProjectInstructionsUpdate(call({ error: 'boom', status: 'failed' }))).toBe(false);
        expect(isProjectInstructionsUpdate(call({ result: JSON.stringify({ error: 'Project not found' }) }))).toBe(false);
        expect(isProjectInstructionsUpdate(call({ toolName: 'pad_set' }))).toBe(false);
    });

    it('detects a cleared update', () => {
        expect(projectInstructionsCleared({ result: JSON.stringify({ updated: true, length: 0, cleared: true }) })).toBe(true);
        expect(projectInstructionsCleared({ result: JSON.stringify({ updated: true, length: 4 }), args: { instructions: 'Rule' } })).toBe(false);
    });
});

describe('ProjectInstructionsLine', () => {
    it('shows New for an unread update and Manage opens the project settings', () => {
        const open = vi.fn();
        render(
            <ProjectInstructionsOpenerProvider value={open}>
                <ChatUnreadTurnProvider value={3}>
                    <ProjectInstructionsLine wsId="group-p" turnIndex={4} />
                </ChatUnreadTurnProvider>
            </ProjectInstructionsOpenerProvider>,
        );
        expect(screen.getByTestId('project-instructions-line').textContent).toContain('Updated project instructions');
        expect(screen.getByTestId('project-instructions-line-new')).toBeTruthy();
        fireEvent.click(screen.getByTestId('project-instructions-manage'));
        expect(open).toHaveBeenCalledWith('group-p');
    });

    it('omits New for a read update and Manage without a host opener', () => {
        render(
            <ChatUnreadTurnProvider value={5}>
                <ProjectInstructionsLine wsId="group-p" turnIndex={2} cleared />
            </ChatUnreadTurnProvider>,
        );
        expect(screen.getByTestId('project-instructions-line').textContent).toContain('Cleared project instructions');
        expect(screen.queryByTestId('project-instructions-line-new')).toBeNull();
        expect(screen.queryByTestId('project-instructions-manage')).toBeNull();
    });
});
