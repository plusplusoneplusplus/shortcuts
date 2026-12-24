import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CocClient } from '../../../src/react/api/coc-client';
import { ShareMenu } from '../../../src/react/features/canvas/components/ShareMenu';
import { rpcError, rpcFetch } from '../../helpers/rpc-fetch';

let handlers: Record<string, (body: any) => unknown>;
const fetch = rpcFetch(Object.fromEntries(
    ['ListShares', 'ListStorageAccounts', 'CreateShare', 'UpdateShare', 'RenewShare', 'DeleteShare'].map(method => [`ShareService/${method}`, (body: any) => handlers[method](body)]),
));
const client = { options: { baseUrl: '', apiBasePath: '/api', fetch } } as unknown as CocClient;
const ANYONE = 'SHARE_AUDIENCE_ANYONE';
const ORGANIZATION = 'SHARE_AUDIENCE_ORGANIZATION';
const home = { id: 'home', providerId: 'onedrive', login: 'ada@outlook.example', audiences: [ANYONE] };
const work = { id: 'work', providerId: 'onedrive', login: 'ada@contoso.example', audiences: [ORGANIZATION, ANYONE] };

describe('ShareMenu', () => {
    let share: Record<string, unknown> | undefined;
    beforeEach(() => {
        share = undefined;
        handlers = {
            ListShares: () => ({ shares: share ? [share] : [] }),
            ListStorageAccounts: () => ({ accounts: [home, work] }),
            CreateShare: body => ({ share: share = { ...body, url: 'https://drive.example/1' } }),
            UpdateShare: () => ({ share: share = { ...share, isOutOfDate: false } }),
            DeleteShare: () => { share = undefined; return {}; },
        };
    });
    const menu = (revision = '1') => <ShareMenu client={client} documentId="doc" revision={revision} />;
    const text = (id: string) => screen.getByTestId(id).textContent;

    it('shares with the chosen account and people, updates the copy and stops', async () => {
        const view = render(menu());
        fireEvent.click(await screen.findByTestId('canvas-panel-share'));
        fireEvent.change(await screen.findByTestId('share-account'), { target: { value: 'work' } });
        const who = screen.getByTestId('share-who') as HTMLSelectElement;
        expect([...who.options].map(option => option.text)).toEqual(['People in your organization with the link can view', 'Anyone with the link can view']);
        fireEvent.click(screen.getByTestId('share-create'));
        expect(((await screen.findByTestId('share-link')) as HTMLInputElement).value).toBe('https://drive.example/1');
        expect(share).toMatchObject({ documentId: 'doc', accountId: 'work', audience: ORGANIZATION });
        expect(text('share-audience')).toContain('ada@contoso.example');
        expect(text('canvas-panel-share')).toBe('Shared');
        expect(screen.queryByTestId('share-update')).toBeNull();
        expect(screen.queryByTestId('share-renew')).toBeNull();
        expect(screen.queryByTestId('share-end')).toBeNull();

        share = { ...share, isOutOfDate: true };
        view.rerender(menu('2'));
        fireEvent.click(await screen.findByTestId('share-update'));
        await waitFor(() => expect(screen.queryByTestId('share-out-of-date')).toBeNull());
        fireEvent.click(screen.getByTestId('share-stop'));
        await screen.findByTestId('share-create');
        expect(text('canvas-panel-share')).toBe('Share');
    });

    it('says when a link ends, and makes a new one', async () => {
        const bucket = { id: 'b', providerId: 's3', login: 'drop', audiences: [ANYONE], links: 'STORAGE_LINKS_EXPIRING' };
        const day = 24 * 3_600_000;
        const ending = (inMs: number) => String(Date.now() + inMs);
        handlers.ListStorageAccounts = () => ({ accounts: [bucket] });
        handlers.CreateShare = body => ({ share: share = { ...body, url: 'https://drop.example/1', expiresAt: ending(7 * day) } });
        handlers.RenewShare = () => ({ share: share = { ...share, url: 'https://drop.example/2', expiresAt: ending(7 * day) } });
        const view = render(menu());
        fireEvent.click(await screen.findByTestId('canvas-panel-share'));
        await screen.findByTestId('share-will-end');
        fireEvent.click(screen.getByTestId('share-create'));
        expect((await screen.findByTestId('share-end')).textContent).toMatch(/^Works until .*\d/);
        share = { ...share, expiresAt: ending(-day) };
        view.rerender(menu('2'));
        await waitFor(() => expect(text('share-end')).toMatch(/^This link ended on /));
        fireEvent.click(screen.getByTestId('share-renew'));
        await waitFor(() => expect((screen.getByTestId('share-link') as HTMLInputElement).value).toBe('https://drop.example/2'));
        expect(text('share-end')).toMatch(/^Works until /);
    });

    it('names the provider where accounts are at several', async () => {
        const providers = [{ id: 'onedrive', name: 'OneDrive' }, { id: 'other', name: 'Other Storage' }];
        const options = async () => {
            const view = render(menu());
            fireEvent.click(await screen.findByTestId('canvas-panel-share'));
            const select = await screen.findByTestId('share-account') as HTMLSelectElement;
            const found = [...select.options].map(option => option.text);
            view.unmount();
            return found;
        };
        handlers.ListStorageAccounts = () => ({ accounts: [home, work], providers });
        expect(await options()).toEqual(['ada@outlook.example', 'ada@contoso.example']);
        handlers.ListStorageAccounts = () => ({ accounts: [home, { ...work, providerId: 'other' }], providers });
        expect(await options()).toEqual(['ada@outlook.example · OneDrive', 'ada@contoso.example · Other Storage']);
    });

    it('shows an error, and a copy left halfway can be removed', async () => {
        handlers.CreateShare = () => {
            share = { documentId: 'doc', accountId: 'home' };
            throw rpcError('unavailable', 'OneDrive is busy');
        };
        const view = render(menu());
        fireEvent.click(await screen.findByTestId('canvas-panel-share'));
        fireEvent.click(await screen.findByTestId('share-create'));
        expect((await screen.findByTestId('share-error')).textContent).toContain('OneDrive is busy');
        view.rerender(menu('2'));
        fireEvent.click(await screen.findByTestId('share-stop'));
        await screen.findByTestId('share-create');
        expect(text('canvas-panel-share')).toBe('Share');
    });

    it('sends a person without an account to the settings', async () => {
        handlers.ListStorageAccounts = () => ({});
        render(menu());
        fireEvent.click(await screen.findByTestId('canvas-panel-share'));
        expect((await screen.findByTestId('share-connect')).getAttribute('href')).toBe('#admin/settings/providers');
    });

    it('is hidden where the server cannot share', async () => {
        const list = vi.fn(() => { throw rpcError('unimplemented', 'no'); });
        handlers.ListShares = list;
        const { container } = render(menu());
        await waitFor(() => expect(list).toHaveBeenCalled());
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
        expect(container.innerHTML).toBe('');
    });
});
