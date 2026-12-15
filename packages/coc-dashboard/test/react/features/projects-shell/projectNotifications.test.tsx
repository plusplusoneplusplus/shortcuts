/**
 * Project notifications: the browser shows the server's notifications only
 * while the page is away, clicking opens the chat, and the Notifications
 * settings section saves the three switches.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { create } from '@bufbuild/protobuf';
import { ProjectNotificationSchema, type ProjectNotification } from '@plusplusoneplusplus/coc-api';
import { projectNotificationHash, startProjectNotifications } from '../../../../src/react/features/projects-shell/projectNotifications';
import type { ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';

const getRepoGroup = vi.fn();
const saveProjectSettingsPatch = vi.fn();
vi.mock('../../../../src/react/repos/repoGroupService', async importOriginal =>
    (await import('../../../helpers/project-rpc')).repoGroupServiceWith(importOriginal, { get: (...a: unknown[]) => getRepoGroup(...a) }));
// Saves are recorded as group patches ({ notifications }).
vi.mock('../../../../src/react/features/projects-shell/projectActions', async importOriginal => {
    const { groupPatch, groupProject } = await import('../../../helpers/project-rpc');
    return {
        ...(await importOriginal<object>()),
        saveProjectSettingsPatch: async (id: string, fields: any, paths: string[], baseUrl?: string) =>
            groupProject(await saveProjectSettingsPatch(id, groupPatch(fields, paths), baseUrl)),
    };
});

import { ProjectSettingsDialog } from '../../../../src/react/features/projects-shell/ProjectSettingsDialog';

const note = (patch: Partial<ProjectNotification>) => create(ProjectNotificationSchema, { projectId: 'group-p', chatId: 'c1', title: 'Fix login', body: 'Which branch?', kind: 'needs_input', ...patch });

async function* stream(items: ProjectNotification[]) {
    for (const n of items) yield { event: { case: 'notification', value: n } };
}

describe('project notifications (browser)', () => {

    it('aborts an unsupported subscription before giving up', async () => {
        const signals: AbortSignal[] = [];
        const watch = vi.fn((signal: AbortSignal) => {
            signals.push(signal);
            return (async function* () {
                yield { event: { case: 'ended', value: { code: 'unimplemented' } } };
            })();
        });
        const stop = startProjectNotifications({ watch });
        await vi.waitFor(() => expect(signals[0].aborted).toBe(true));
        expect(watch).toHaveBeenCalledTimes(1);
        stop();
    });

    it('aborts each request before reconnecting and cancels a pending retry on dispose', async () => {
        vi.useFakeTimers();
        try {
            const signals: AbortSignal[] = [];
            const watch = vi.fn((signal: AbortSignal) => {
                expect(signals.every(old => old.aborted)).toBe(true);
                signals.push(signal);
                return (async function* () { throw new Error('disconnected'); })();
            });
            const stop = startProjectNotifications({ watch });
            await vi.advanceTimersByTimeAsync(60_000);
            expect(watch.mock.calls.length).toBeGreaterThan(1);
            stop();
            const attempts = watch.mock.calls.length;
            await vi.advanceTimersByTimeAsync(60_000);
            expect(watch).toHaveBeenCalledTimes(attempts);
            expect(signals.every(signal => signal.aborted)).toBe(true);
        } finally { vi.useRealTimers(); }
    });
    it('builds the hash: project chat in the center, threads in the panel', () => {
        expect(projectNotificationHash(note({ projectChat: true, chatId: 'orch' }))).toBe('#repos/group-p/chats/orch');
        expect(projectNotificationHash(note({ threadId: 'sandbox:L1' }))).toBe('#repos/group-p/project?thread=sandbox%3AL1');
        expect(projectNotificationHash(note({}))).toBe('#repos/group-p/project?thread=c1');
    });

    it('shows notifications only while away, and opens the chat on click', async () => {
        const shown: Array<{ n: ProjectNotification; open: () => void }> = [];
        const navigate = vi.fn();
        let away = false;
        const items = [note({ chatId: 'a' }), note({ chatId: 'b' })];
        const stop = startProjectNotifications({
            watch: () => (async function* () {
                for (const [i, n] of items.entries()) { away = i === 1; yield* stream([n]); }
                await new Promise(() => undefined);
            })(),
            isAway: () => away,
            show: (n, open) => shown.push({ n, open }),
            navigate,
        });
        await vi.waitFor(() => expect(shown).toHaveLength(1));
        expect(shown[0].n.chatId).toBe('b');
        shown[0].open();
        expect(navigate).toHaveBeenCalledWith('#repos/group-p/project?thread=b');
        stop();
    });
});

describe('Project settings > Notifications', () => {
    const project: ShellProject = { selectionId: 'group-p', workspaceId: 'group-p', name: 'Platform', kind: 'group', icon: 'code', color: 'blue' };
    beforeEach(() => {
        getRepoGroup.mockReset().mockResolvedValue({ id: 'group-p', name: 'Platform', members: [] });
        saveProjectSettingsPatch.mockReset().mockImplementation(async (_id, patch) => ({ id: 'group-p', name: 'Platform', members: [], ...patch }));
    });

    it('shows the defaults and saves all three switches on a change', async () => {
        render(<ProjectSettingsDialog project={project} onClose={vi.fn()} onArchive={vi.fn()} onDelete={vi.fn()} onAppearanceSaved={vi.fn()} renderEnvironment={() => null} />);
        await screen.findByTestId('project-settings-instructions');
        fireEvent.click(screen.getByTestId('project-settings-nav-notifications'));
        const sw = (key: string) => screen.getByTestId(`project-settings-notify-${key}-switch`) as HTMLInputElement;
        expect([sw('needsInput').checked, sw('projectChat').checked, sw('threads').checked]).toEqual([true, true, false]);
        fireEvent.click(sw('threads'));
        await vi.waitFor(() => expect(saveProjectSettingsPatch).toHaveBeenCalledWith('group-p', { notifications: { needsInput: true, projectChat: true, threads: true } }, undefined));
        await vi.waitFor(() => expect(sw('threads').checked).toBe(true));
    });
});
