/**
 * Tests for the Projects look's Search page.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { ProcessSearchResult } from '@plusplusoneplusplus/coc-client';

const search = vi.fn();
const summaries = vi.fn();
vi.mock('../../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => ({ processes: { search, summaries } }),
    getSpaCocClientErrorMessage: (_err: unknown, fallback: string) => fallback,
}));

import { SearchView, onePerChat, resultPlace, snippetParts, titleMatches } from '../../../../src/react/features/projects-shell/SearchView';
import { buildProjectSections } from '../../../../src/react/features/projects-shell/projectsModel';

const projects = buildProjectSections(
    [{ id: 'group-a', name: 'Shop', virtual: true }, { id: 'ws-r', name: 'web-app' }],
    [{ id: 'group-x', name: 'Remote', virtual: true, baseUrl: 'http://devbox', remote: { serverId: 'd', serverLabel: 'devbox' } }],
).flatMap(s => s.projects);

function result(processId: string, workspaceId: string, extra: Partial<ProcessSearchResult> = {}): ProcessSearchResult {
    return { processId, workspaceId, turnIndex: 0, role: 'user', snippet: 'fix the <mark>cart</mark> bug', rank: 1, processTitle: `Chat ${processId}`, promptPreview: '', processStatus: 'completed', processType: 'chat', startTime: '2026-01-01T00:00:00Z', ...extra };
}

describe('SearchView', () => {
    beforeEach(() => { search.mockReset(); summaries.mockReset(); summaries.mockResolvedValue({ summaries: [] }); });

    it('matches titles and opening prompts of top-level, unarchived chats', () => {
        const rows = titleMatches([
            { id: 'a', workspaceId: 'w', title: 'Fix the Cart' },
            { id: 'b', workspaceId: 'w', promptPreview: 'why is cart slow' },
            { id: 'c', workspaceId: 'w', title: 'cart', archived: true },
            { id: 'd', workspaceId: 'w', title: 'cart', parentProcessId: 'a' },
            { id: 'e', workspaceId: 'w', title: 'other' },
        ], 'CART');
        expect(rows.map(r => r.processId)).toEqual(['a', 'b']);
        expect(rows[0].processTitle).toBe('Fix the Cart');
        expect(titleMatches([{ id: 'a', workspaceId: 'w', title: 'x' }], ' ')).toEqual([]);
    });

    it('splits snippets into highlighted runs and drops other markup', () => {
        expect(snippetParts('a <mark>b</mark> <b>c</b><MARK>d</MARK>')).toEqual([
            { text: 'a ', hit: false }, { text: 'b', hit: true }, { text: ' c', hit: false }, { text: 'd', hit: true },
        ]);
    });

    it('keeps the first result per chat and places chats', () => {
        expect(onePerChat([result('a', 'x'), result('b', 'x'), result('a', 'y')]).map(r => r.processId)).toEqual(['a', 'b']);
        expect(resultPlace('global-workspace-00', projects)).toEqual({ name: 'No project', selectionId: 'global-workspace-00' });
        expect(resultPlace('group-a', projects)).toEqual({ name: 'Shop', selectionId: 'group-a' });
        expect(resultPlace('ws-r', projects)?.name).toBe('web-app');
        expect(resultPlace('group-x', projects)).toBeNull();
        expect(resultPlace('unknown', projects)).toBeNull();
    });

    it('searches after two characters and links each chat', async () => {
        search.mockResolvedValue({ results: [result('c1', 'group-a'), result('c1', 'group-a'), result('c2', 'global-workspace-00'), result('c3', 'elsewhere')], total: 4 });
        summaries.mockResolvedValue({ summaries: [{ id: 't1', workspaceId: 'ws-r', title: 'Cart totals', promptPreview: 'sum the cart' }, { id: 'c2', workspaceId: 'global-workspace-00', title: 'cart again' }] });
        render(<SearchView projects={projects} />);
        await waitFor(() => expect(summaries).toHaveBeenCalled());
        fireEvent.change(screen.getByTestId('projects-search-input'), { target: { value: 'c' } });
        await new Promise(r => setTimeout(r, 300));
        expect(search).not.toHaveBeenCalled();
        fireEvent.change(screen.getByTestId('projects-search-input'), { target: { value: 'cart' } });
        await waitFor(() => expect(screen.getAllByTestId('projects-search-result')).toHaveLength(3));
        expect(search).toHaveBeenCalledWith({ q: 'cart', limit: 60 }, expect.anything());
        const links = screen.getAllByTestId('projects-search-result');
        expect(links.map(l => l.getAttribute('href'))).toEqual(['#repos/ws-r/chats/t1', '#repos/global-workspace-00/chats/c2', '#repos/group-a/chats/c1']);
        expect(links[0].textContent).toContain('sum the cart');
        expect(links[2].querySelector('mark')?.textContent).toBe('cart');
    });

    it('shows no-match and error states', async () => {
        search.mockResolvedValueOnce({ results: [], total: 0 }).mockRejectedValueOnce(new Error('x'));
        render(<SearchView projects={projects} />);
        fireEvent.change(screen.getByTestId('projects-search-input'), { target: { value: 'zz' } });
        await waitFor(() => expect(screen.getByText('No chats match.')).toBeTruthy());
        fireEvent.change(screen.getByTestId('projects-search-input'), { target: { value: 'zzz' } });
        await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Search failed.'));
    });
});
