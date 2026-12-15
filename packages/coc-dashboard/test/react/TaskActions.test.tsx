/**
 * Tests for TaskActions toolbar — Generate task with AI button.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { ReactNode } from 'react';
import { AppProvider } from '../../src/react/contexts/AppContext';
import { QueueProvider } from '../../src/react/contexts/QueueContext';
import { ToastProvider } from '../../src/react/contexts/ToastContext';
import { TaskProvider } from '../../src/react/contexts/TaskContext';
import { TaskActions } from '../../src/react/tasks/TaskActions';

function Wrap({ children }: { children: ReactNode }) {
    return (
        <AppProvider>
            <QueueProvider>
                <ToastProvider value={{ addToast: vi.fn(), removeToast: vi.fn(), toasts: [] }}>
                    <TaskProvider>
                        {children}
                    </TaskProvider>
                </ToastProvider>
            </QueueProvider>
        </AppProvider>
    );
}

describe('TaskActions — toolbar', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it('does not render a generate-with-ai button (moved to RepoDetail header)', () => {
        render(
            <Wrap>
                <TaskActions
                    wsId="ws1"
                    openFilePath={null}
                    selectedFilePaths={[]}
                    tasksFolderPath="/test/repos/abc/tasks"
                    onClearSelection={vi.fn()}
                />
            </Wrap>
        );
        expect(screen.queryByTestId('generate-with-ai-btn')).toBeNull();
    });

    it('renders copy path when file is open, and no Open in editor button (its route is gone)', () => {
        render(
            <Wrap>
                <TaskActions
                    wsId="ws1"
                    openFilePath="some/file.md"
                    selectedFilePaths={[]}
                    tasksFolderPath="/test/repos/abc/tasks"
                    onClearSelection={vi.fn()}
                />
            </Wrap>
        );
        expect(screen.getByText('Copy path')).toBeTruthy();
        expect(screen.queryByText('Open in editor')).toBeNull();
    });

    it('copies path relative to git root (tasksFolderPath/openFilePath)', async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', {
            value: { writeText },
            configurable: true,
        });

        render(
            <Wrap>
                <TaskActions
                    wsId="ws1"
                    openFilePath="coc/add-retry-logic.plan.md"
                    selectedFilePaths={[]}
                    tasksFolderPath="/test/repos/abc/tasks"
                    onClearSelection={vi.fn()}
                />
            </Wrap>
        );

        fireEvent.click(screen.getByText('Copy path'));
        expect(writeText).toHaveBeenCalledWith('/test/repos/abc/tasks/coc/add-retry-logic.plan.md');
    });

    it('normalizes Windows backslashes in tasksFolderPath when copying', async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', {
            value: { writeText },
            configurable: true,
        });

        const windowsPath = 'C:\\Users\\user\\.coc\\repos\\abc\\tasks';
        render(
            <Wrap>
                <TaskActions
                    wsId="ws1"
                    openFilePath="coc/add-retry-logic.plan.md"
                    selectedFilePaths={[]}
                    tasksFolderPath={windowsPath}
                    onClearSelection={vi.fn()}
                />
            </Wrap>
        );

        fireEvent.click(screen.getByText('Copy path'));
        expect(writeText).toHaveBeenCalledWith('C:/Users/user/.coc/repos/abc/tasks/coc/add-retry-logic.plan.md');
    });
});
