import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OneDriveCard } from '../../../../src/react/admin/accounts/OneDriveCard';
import { rpcError, rpcFetch } from '../../../helpers/rpc-fetch';

const mocks = vi.hoisted(() => ({ handlers: {} as Record<string, (body: any) => unknown> }));
const fetch = rpcFetch(Object.fromEntries(
    ['ListStorageAccounts', 'CreateStorageSignIn', 'GetStorageSignIn', 'DeleteStorageSignIn', 'DeleteStorageAccount']
        .map(method => [`ShareService/${method}`, (body: any) => mocks.handlers[method](body)]),
));
const server = { client: { options: { baseUrl: '', apiBasePath: '/api', fetch } } };
vi.mock('../../../../src/react/admin/adminTarget', () => ({ useAdminServer: () => server }));

const ada = { id: 'a', provider: 'STORAGE_PROVIDER_ONEDRIVE', login: 'ada@contoso.example', displayName: 'Ada', audiences: ['SHARE_AUDIENCE_ORGANIZATION'] };
const waiting = { id: 's', state: 'STORAGE_SIGN_IN_STATE_WAITING', userCode: 'CODE-1', verificationUri: 'https://microsoft.com/devicelogin' };

describe('OneDriveCard', () => {
    const onError = vi.fn();
    const onSuccess = vi.fn();
    beforeEach(() => { onError.mockReset(); onSuccess.mockReset(); vi.useFakeTimers({ shouldAdvanceTime: true }); });
    afterEach(() => { vi.useRealTimers(); });
    const show = () => render(<OneDriveCard onError={onError} onSuccess={onSuccess} />);

    it('connects an account with a code and removes it', async () => {
        let accounts: unknown[] = [];
        mocks.handlers = {
            ListStorageAccounts: () => ({ accounts }),
            CreateStorageSignIn: () => ({ signIn: { ...waiting, expiresAt: String(Date.now() + 600_000) } }),
            GetStorageSignIn: () => { accounts = [ada]; return { signIn: { id: 's', state: 'STORAGE_SIGN_IN_STATE_DONE', account: ada } }; },
            DeleteStorageAccount: ({ id }) => { expect(id).toBe('a'); accounts = []; return {}; },
        };
        show();
        fireEvent.click(await screen.findByTestId('onedrive-connect'));
        expect((await screen.findByTestId('device-code')).textContent).toBe('CODE-1');
        expect(screen.getByTestId('device-code-link').getAttribute('href')).toBe('https://microsoft.com/devicelogin');
        await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
        await screen.findByTestId('onedrive-row-ada@contoso.example');
        expect(onSuccess).toHaveBeenCalledWith('Added ada@contoso.example');
        fireEvent.click(screen.getByTestId('onedrive-remove'));
        fireEvent.click(screen.getByTestId('onedrive-remove-confirm'));
        await waitFor(() => expect(screen.queryByTestId('onedrive-row-ada@contoso.example')).toBeNull());
        expect(onError).not.toHaveBeenCalled();
    });

    it('says why a sign-in or a removal failed', async () => {
        mocks.handlers = {
            ListStorageAccounts: () => ({ accounts: [ada] }),
            CreateStorageSignIn: () => ({ signIn: { ...waiting, expiresAt: String(Date.now() + 600_000) } }),
            GetStorageSignIn: () => ({ signIn: { id: 's', state: 'STORAGE_SIGN_IN_STATE_FAILED', error: 'The code expired. Start again.' } }),
            DeleteStorageAccount: () => { throw rpcError('failed_precondition', '1 artifact is shared with this account.'); },
        };
        show();
        fireEvent.click(await screen.findByTestId('onedrive-connect'));
        await screen.findByTestId('device-code');
        await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
        await waitFor(() => expect(onError).toHaveBeenCalledWith('The code expired. Start again.'));
        fireEvent.click(screen.getByTestId('onedrive-remove'));
        fireEvent.click(screen.getByTestId('onedrive-remove-confirm'));
        await waitFor(() => expect(onError).toHaveBeenLastCalledWith(expect.stringContaining('1 artifact is shared')));
    });

    it('is hidden where the server cannot share', async () => {
        const list = vi.fn(() => { throw rpcError('unimplemented', 'no'); });
        mocks.handlers = { ListStorageAccounts: list };
        const { container } = show();
        await waitFor(() => expect(list).toHaveBeenCalled());
        await act(async () => { await vi.advanceTimersByTimeAsync(50); });
        expect(container.innerHTML).toBe('');
        expect(onError).not.toHaveBeenCalled();
    });
});
