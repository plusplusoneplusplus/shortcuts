import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create, toJson, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { GetSandboxResponseSchema, ListSandboxesResponseSchema, SandboxSchema, SandboxState, type Sandbox } from '@plusplusoneplusplus/coc-api';
import { SandboxListCard, sandboxChatsLine, sandboxRowState, sandboxUsedBy } from '../../../src/react/admin/SandboxListCard';
import { rpcBaseFromApiBase } from '../../../src/react/api/rpc';

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), server: {} as { fetch: typeof fetch; apiBase: string; isRemote: boolean } }));
vi.mock('../../../src/react/admin/adminTarget', () => ({
    useAdminServer: () => mocks.server,
}));

function row(over: MessageInitShape<typeof SandboxSchema> = {}): Sandbox {
    return create(SandboxSchema, {
        id: 'sb1', title: 'Global search', state: SandboxState.READY, branch: 'coc/global-search-1', repos: ['shortcuts'],
        local: true, serverId: 'me', projectId: 'group-coc', projectName: 'CoC',
        chats: [{ chatId: 'queue_1', title: 'Global search', status: 'running' }],
        sizeBytes: BigInt(1.5 * 1024 ** 3), createdAt: timestampFromDate(new Date('2026-12-12T00:00:00Z')), activityAt: timestampFromDate(new Date()),
        ...over,
    });
}

const ROWS = [
    row(),
    row({ id: 'sb2', title: 'Fix login', local: false, serverId: 'id-laptop', serverLabel: 'laptop', projectId: 'group-shop', projectName: '', chats: [{ chatId: 'q2', title: 'Fix login', status: 'completed', waitingOnYou: true }], availableRepos: ['docs'] }),
    row({ id: 'sb3', title: 'Dark mode', state: SandboxState.PARKED, chats: [] }),
    row({ id: 'sb4', title: 'Parser', state: SandboxState.FAILED, error: 'clone failed', chats: [], local: false, serverId: 'devbox', projectId: '', projectName: '' }),
];

/** A Connect JSON answer for ListSandboxes. */
const listBody = (sandboxes: Sandbox[]) => new Response(JSON.stringify(toJson(ListSandboxesResponseSchema, create(ListSandboxesResponseSchema, { sandboxes }))), { headers: { 'content-type': 'application/json' } });
const rpcCalls = (method: string) => mocks.fetch.mock.calls.filter(([url]) => String(url).endsWith(`/coc.v1.SandboxService/${method}`));

describe('SandboxListCard helpers', () => {
    it('describes state, owner and chats', () => {
        expect(ROWS.map(sandboxRowState)).toEqual(['running', 'ready', 'parked', 'failed']);
        expect(sandboxUsedBy(ROWS[0])).toBe('Project CoC · this computer');
        expect(sandboxUsedBy(ROWS[1])).toBe('Project group-shop · from laptop');
        expect(sandboxUsedBy(ROWS[3])).toBe('Server devbox (no project)');
        expect(sandboxChatsLine(ROWS[0])).toBe('1 chat: Global search (running)');
        expect(sandboxChatsLine(ROWS[1])).toBe('1 chat: Fix login (waiting on you)');
        expect(sandboxChatsLine(ROWS[2])).toMatch(/Work kept on its branch/);
    });

    it('derives the RPC base from the REST base', () => {
        expect(rpcBaseFromApiBase('/api')).toBe('');
        expect(rpcBaseFromApiBase('https://m.test/api/')).toBe('https://m.test');
        expect(rpcBaseFromApiBase('/api/agent/a1')).toBe('/api/agent/a1');
    });
});

describe('SandboxListCard', () => {
    beforeEach(() => {
        mocks.fetch.mockReset();
        mocks.server = { fetch: mocks.fetch as unknown as typeof fetch, apiBase: 'https://m.test/api', isRemote: false };
    });

    it('lists every sandbox with who uses it, filters by state and opens a chat', async () => {
        mocks.fetch.mockImplementation(async () => listBody(ROWS));
        render(<SandboxListCard />);
        await waitFor(() => expect(screen.getAllByTestId('sandbox-row')).toHaveLength(4));
        expect(rpcCalls('ListSandboxes')[0][0]).toBe('https://m.test/rpc/coc.v1.SandboxService/ListSandboxes');
        expect(screen.getAllByTestId('sandbox-used-by').map(el => el.textContent)).toContain('Project group-shop · from laptop');
        expect(screen.getByText('can add docs')).toBeInTheDocument();
        expect(screen.getAllByTestId('sandbox-open-chat')[0]).toHaveAttribute('href', '#process/queue_1');

        fireEvent.click(screen.getByTestId('sandbox-filter-parked'));
        expect(screen.getAllByTestId('sandbox-row').map(el => el.getAttribute('data-state'))).toEqual(['parked']);
        expect(screen.getByTestId('sandbox-restore')).toBeInTheDocument();
        expect(within(screen.getByTestId('sandbox-row')).getByTestId('sandbox-measured-size')).toHaveTextContent('—');
    });

    it('discards after a confirm click and reloads', async () => {
        mocks.fetch.mockImplementation(async (url: string) => String(url).endsWith('/DeleteSandbox')
            ? new Response('{}', { headers: { 'content-type': 'application/json' } })
            : listBody([ROWS[1]]));
        render(<SandboxListCard />);
        fireEvent.click(await screen.findByTestId('sandbox-discard'));
        fireEvent.click(await screen.findByTestId('sandbox-discard-confirm'));
        expect(screen.queryByTestId('sandbox-discard-warning')).not.toBeInTheDocument();
        await waitFor(() => expect(rpcCalls('DeleteSandbox')).toHaveLength(1));
        expect(JSON.parse(new TextDecoder().decode(rpcCalls('DeleteSandbox')[0][1]?.body as Uint8Array))).toEqual({ id: 'sb2', force: true });
        await waitFor(() => expect(rpcCalls('ListSandboxes')).toHaveLength(2));
    });

    it.each([
        [[{ name: 'shortcuts', unpushedCommits: 2 }], "This loses 2 unpushed commits in shortcuts. The thread can't continue unless its branch was pushed."],
        [[{ name: 'app', unpushedCommits: 1 }, { name: 'lib', uncommitted: true }], "This loses 1 unpushed commit in app, uncommitted changes in lib. The thread can't continue unless its branch was pushed."],
        [[{ name: 'app', uncommitted: true, unreadable: true }], "This loses any work in app (Git can't read it, so CoC can't tell what it holds). The thread can't continue unless its branch was pushed."],
        [[], null],
    ])('warns before removing only when work is not pushed (%j)', async (repos, warning) => {
        mocks.fetch.mockImplementation(async (url: string) => String(url).endsWith('/GetSandbox')
            ? new Response(JSON.stringify(toJson(GetSandboxResponseSchema, create(GetSandboxResponseSchema, { closeCheck: { repos } }))), { headers: { 'content-type': 'application/json' } })
            : listBody([ROWS[2]]));
        render(<SandboxListCard />);
        fireEvent.click(await screen.findByTestId('sandbox-discard'));
        await screen.findByTestId('sandbox-discard-confirm');
        expect(screen.queryByTestId('sandbox-discard-warning')?.textContent ?? null).toBe(warning);
        expect(rpcCalls('DeleteSandbox')).toHaveLength(0);
    });

    it('names the sandbox in the remove question', async () => {
        mocks.fetch.mockImplementation(async () => listBody([ROWS[1]]));
        render(<SandboxListCard />);
        fireEvent.click(await screen.findByTestId('sandbox-discard'));
        expect(await screen.findByTestId('sandbox-discard-question')).toHaveTextContent('Remove "Fix login" for good?');
    });

    describe('on a phone', () => {
        const original = window.matchMedia;
        beforeEach(() => {
            window.matchMedia = ((query: string) => ({
                matches: query === '(max-width: 767px)', media: query, addEventListener: () => {}, removeEventListener: () => {},
            })) as unknown as typeof window.matchMedia;
        });
        afterEach(() => { window.matchMedia = original; });

        it('shows each sandbox as a card with its buttons and a Details toggle', async () => {
            mocks.fetch.mockImplementation(async () => listBody(ROWS));
            render(<SandboxListCard />);
            await waitFor(() => expect(screen.getAllByTestId('sandbox-row')).toHaveLength(4));
            expect(screen.getByTestId('sandbox-list').tagName).toBe('UL');
            expect(screen.queryByRole('table')).not.toBeInTheDocument();
            const parked = screen.getAllByTestId('sandbox-row')[2];
            expect(within(parked).getByText('Dark mode')).toBeInTheDocument();
            expect(within(parked).getByTestId('sandbox-restore')).toBeInTheDocument();
            expect(within(parked).getByTestId('sandbox-discard')).toBeInTheDocument();
            expect(within(parked).queryByTestId('sandbox-startup')).not.toBeInTheDocument();
            fireEvent.click(within(parked).getByTestId('sandbox-details'));
            expect(within(parked).getByRole('button', { name: 'Hide details' })).toBeInTheDocument();
            fireEvent.click(within(parked).getByTestId('sandbox-discard'));
            expect(await within(parked).findByTestId('sandbox-discard-question')).toHaveTextContent('Remove "Dark mode" for good?');
            expect(within(parked).getByTestId('sandbox-discard-confirm')).toBeInTheDocument();
        });
    });

    it('shows the server error when an action fails', async () => {
        mocks.fetch.mockImplementation(async (url: string) => String(url).endsWith('/UpdateSandbox')
            ? new Response(JSON.stringify({ code: 'failed_precondition', message: 'disk is full' }), { status: 400, headers: { 'content-type': 'application/json' } })
            : listBody([ROWS[2]]));
        render(<SandboxListCard />);
        fireEvent.click(await screen.findByTestId('sandbox-restore'));
        expect(await screen.findByTestId('sandbox-action-error')).toHaveTextContent('Dark mode: disk is full');
    });

    it('says when the machine is too old to list sandboxes', async () => {
        mocks.fetch.mockResolvedValue(new Response('', { status: 404 }));
        render(<SandboxListCard />);
        expect(await screen.findByRole('alert')).toHaveTextContent('older CoC');
    });
});
