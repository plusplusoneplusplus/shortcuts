/**
 * Project order and server-kept pins in the Projects shell: sorting by the
 * server's sort_order, pending overrides, pin migration, and sidebar drag.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ProjectSidebar } from '../../../../src/react/features/projects-shell/ProjectSidebar';
import {
    applyProjectOverrides, buildProjectSections, effectivePinned, movedId, pinKey, reorderIds, reorderedSortOrders, splitProjects,
} from '../../../../src/react/features/projects-shell/projectsModel';

const group = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, name, virtual: true, ...extra });

describe('project order', () => {
    it('sorts projects by the server sort_order, else by name', () => {
        const [local] = buildProjectSections([
            group('group-a', 'Alpha', { projectSortOrder: 2, projectPinned: false }),
            group('group-b', 'Beta', { projectSortOrder: 0, projectPinned: true }),
            group('group-c', 'Gamma', { projectSortOrder: 1, projectPinned: false }),
        ]);
        expect(local.projects.map(p => p.workspaceId)).toEqual(['group-b', 'group-c', 'group-a']);
        expect(local.projects[0]).toMatchObject({ pinned: true, sortOrder: 0 });
        const [old] = buildProjectSections([group('group-b', 'Beta'), group('group-a', 'Alpha')]);
        expect(old.projects.map(p => p.workspaceId)).toEqual(['group-a', 'group-b']);
        expect(old.projects[0].pinned).toBeUndefined();
    });

    it('movedId finds the one dragged id', () => {
        expect(movedId(['a', 'b', 'c'], ['c', 'a', 'b'])).toBe('c');
        expect(movedId(['a', 'b', 'c'], ['b', 'c', 'a'])).toBe('a');
        expect(movedId(['a', 'b', 'c'], ['b', 'a', 'c'])).toBe('a');
        expect(movedId(['a', 'b'], ['a', 'b'])).toBeNull();
    });
    it('reorderIds moves one id above or below another', () => {
        expect(reorderIds(['a', 'b', 'c'], 'c', 'a', 'above')).toEqual(['c', 'a', 'b']);
        expect(reorderIds(['a', 'b', 'c'], 'a', 'c', 'below')).toEqual(['b', 'c', 'a']);
        expect(reorderIds(['a', 'b', 'c'], 'a', 'b', 'above')).toBeNull();
        expect(reorderIds(['a', 'b'], 'a', 'zzz', 'above')).toBeNull();
    });

    it('applies pending places and pins, reusing the dragged projects\' slots', () => {
        const sections = buildProjectSections([
            group('group-a', 'Alpha', { projectSortOrder: 3 }),
            group('group-b', 'Beta', { projectSortOrder: 5 }),
            group('group-c', 'Gamma', { projectSortOrder: 7 }),
        ]);
        const projects = sections[0].projects;
        const sortOrder = reorderedSortOrders(projects, ['group-c', 'group-a', 'group-b']);
        expect(sortOrder).toEqual({ 'group-c': 3, 'group-a': 5, 'group-b': 7 });
        const [after] = applyProjectOverrides(sections, { pinned: { 'group-b': true }, sortOrder });
        expect(after.projects.map(p => [p.workspaceId, p.pinned])).toEqual([['group-c', undefined], ['group-a', undefined], ['group-b', true]]);
    });

    it('effectivePinned: server pins first, browser keys after, and moves old browser project pins to the server', () => {
        const [local] = buildProjectSections([
            group('group-a', 'Alpha', { projectSortOrder: 0, projectPinned: true }),
            group('group-b', 'Beta', { projectSortOrder: 1, projectPinned: false }),
            group('group-old', 'Old server', {}),
        ]);
        const key = (id: string) => pinKey({ kind: 'project', selectionId: id });
        const { pinned, toMigrate } = effectivePinned([key('group-b'), 'chat:c1', key('group-old')], local.projects);
        expect(pinned).toEqual([key('group-a'), 'chat:c1', key('group-old')]);
        expect(toMigrate.map(p => p.workspaceId)).toEqual(['group-b']);
    });
});

describe('ProjectSidebar drag to reorder', () => {
    const { projectSections, repos } = splitProjects(buildProjectSections([
        group('group-p', 'Pinned one', { projectSortOrder: 0, projectPinned: true }),
        group('group-q', 'Pinned two', { projectSortOrder: 1, projectPinned: true }),
        group('group-a', 'Alpha', { projectSortOrder: 2, projectPinned: false }),
        group('group-b', 'Beta', { projectSortOrder: 3, projectPinned: false }),
        group('group-c', 'Gamma', { projectSortOrder: 4, projectPinned: false }),
    ]));
    const pinned = effectivePinned([], projectSections.flatMap(s => s.projects)).pinned;

    function renderIt(onReorderProjects = vi.fn()) {
        render(<ProjectSidebar projectSections={projectSections} repos={repos} recents={[]} route={{ kind: 'home' } as never}
            activeSelectionId={null} inboxCount={0} pinned={pinned} onTogglePin={vi.fn()} onNewProject={vi.fn()}
            onReorderProjects={onReorderProjects} />);
        return onReorderProjects;
    }
    const rowOf = (name: string) => screen.getByText(name).closest('[data-reorderable]') as HTMLElement;

    it('drops a project below another in its section', () => {
        const onReorder = renderIt();
        const from = rowOf('Alpha');
        const to = rowOf('Gamma');
        const dataTransfer = { effectAllowed: '', dropEffect: '', setData: vi.fn(), getData: vi.fn(), types: [] };
        fireEvent.dragStart(from, { dataTransfer });
        fireEvent.dragOver(to, { dataTransfer });
        expect(screen.getByTestId('projects-drop-line')).toBeTruthy();
        fireEvent.drop(to, { dataTransfer });
        expect(onReorder).toHaveBeenCalledTimes(1);
        const [list, order] = onReorder.mock.calls[0];
        expect(list.map((p: { workspaceId: string }) => p.workspaceId)).toEqual(['group-a', 'group-b', 'group-c']);
        expect(order).toEqual(['group-b', 'group-c', 'group-a']);
    });

    it('reorders Pinned on its own, and refuses drops across lists', () => {
        // jsdom drag events carry no clientY, so drops land below the target row.
        const onReorder = renderIt();
        const dataTransfer = { effectAllowed: '', dropEffect: '', setData: vi.fn(), getData: vi.fn(), types: [] };
        fireEvent.dragStart(rowOf('Pinned one'), { dataTransfer });
        fireEvent.drop(rowOf('Alpha'), { dataTransfer });
        expect(onReorder).not.toHaveBeenCalled();
        fireEvent.drop(rowOf('Pinned two'), { dataTransfer });
        expect(onReorder.mock.calls[0][1]).toEqual(['group-q', 'group-p']);
    });

    it('moves a focused row with Alt+Arrow keys', () => {
        const onReorder = renderIt();
        fireEvent.keyDown(rowOf('Beta'), { key: 'ArrowUp', altKey: true });
        expect(onReorder.mock.calls[0][1]).toEqual(['group-b', 'group-a', 'group-c']);
    });
});
