import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StorageCard } from '../../../../src/react/admin/accounts/StorageCard';
import { rpcError, rpcFetch } from '../../../helpers/rpc-fetch';

const mocks = vi.hoisted(() => ({ handlers: {} as Record<string, (body: any) => unknown> }));
const fetch = rpcFetch(Object.fromEntries(
    ['ListStorageAccounts', 'CreateStorageSignIn', 'GetStorageSignIn', 'AnswerStorageSignIn', 'DeleteStorageSignIn', 'CreateStorageAccount', 'DeleteStorageAccount']
        .map(method => [`ShareService/${method}`, (body: any) => mocks.handlers[method](body)]),
));
const server = { client: { options: { baseUrl: '', apiBasePath: '/api', fetch } } };
vi.mock('../../../../src/react/admin/adminTarget', () => ({ useAdminServer: () => server }));

const ada = { id: 'a', providerId: 'onedrive', login: 'ada@contoso.example', displayName: 'Ada', audiences: ['SHARE_AUDIENCE_ORGANIZATION'] };
const providers = [{ id: 'onedrive', name: 'OneDrive' }, { id: 'other', name: 'Other Storage' }];
const waiting = { id: 's', state: 'STORAGE_SIGN_IN_STATE_WAITING', userCode: 'CODE-1', verificationUri: 'https://microsoft.com/devicelogin' };

describe('StorageCard', () => {
    const onError = vi.fn();
    const onSuccess = vi.fn();
    beforeEach(() => { onError.mockReset(); onSuccess.mockReset(); vi.useFakeTimers({ shouldAdvanceTime: true }); });
    afterEach(() => { vi.useRealTimers(); });
    const show = () => render(<StorageCard onError={onError} onSuccess={onSuccess} />);

    it('connects an account with a code and removes it', async () => {
        let accounts: unknown[] = [];
        mocks.handlers = {
            ListStorageAccounts: () => ({ accounts, providers }),
            CreateStorageSignIn: ({ providerId }) => {
                expect(providerId).toBe('onedrive');
                return { signIn: { ...waiting, expiresAt: String(Date.now() + 600_000) } };
            },
            GetStorageSignIn: () => { accounts = [ada]; return { signIn: { id: 's', state: 'STORAGE_SIGN_IN_STATE_DONE', account: ada } }; },
            DeleteStorageAccount: ({ id }) => { expect(id).toBe('a'); accounts = []; return {}; },
        };
        show();
        fireEvent.click(await screen.findByTestId('storage-connect-onedrive'));
        expect((await screen.findByTestId('device-code')).textContent).toBe('CODE-1');
        expect(screen.getByTestId('device-code-link').getAttribute('href')).toBe('https://microsoft.com/devicelogin');
        await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
        expect((await screen.findByTestId('storage-row-ada@contoso.example')).textContent).toContain('Ada · OneDrive');
        expect(onSuccess).toHaveBeenCalledWith('Added ada@contoso.example');
        fireEvent.click(screen.getByTestId('storage-remove'));
        fireEvent.click(screen.getByTestId('storage-remove-confirm'));
        await waitFor(() => expect(screen.queryByTestId('storage-row-ada@contoso.example')).toBeNull());
        expect(onError).not.toHaveBeenCalled();
    });

    it('takes the code that the page of a provider shows', async () => {
        let answered = '';
        mocks.handlers = {
            ListStorageAccounts: () => ({ providers }),
            CreateStorageSignIn: ({ providerId }) => {
                expect(providerId).toBe('other');
                return { signIn: { ...waiting, userCode: '', expiresAt: String(Date.now() + 600_000) } };
            },
            GetStorageSignIn: () => ({ signIn: { ...waiting, userCode: '', expiresAt: String(Date.now() + 600_000) } }),
            AnswerStorageSignIn: ({ code }) => {
                if (code === 'early') throw rpcError('unavailable', 'Try again');
                answered = code;
                return {};
            },
        };
        show();
        fireEvent.click(await screen.findByTestId('storage-connect-other'));
        const input = await screen.findByTestId('sign-in-code') as HTMLInputElement;
        expect(screen.queryByTestId('device-code')).toBeNull();
        expect(screen.queryByTestId('device-code-copy')).toBeNull();
        fireEvent.change(input, { target: { value: 'early' } });
        fireEvent.click(screen.getByTestId('sign-in-code-send'));
        await waitFor(() => expect(onError).toHaveBeenCalledWith(expect.stringContaining('Try again')));
        await waitFor(() => expect(input.disabled).toBe(false));
        fireEvent.change(input, { target: { value: ' good ' } });
        fireEvent.click(screen.getByTestId('sign-in-code-send'));
        await waitFor(() => expect(answered).toBe('good'));
        expect(input.disabled).toBe(true);
    });

    it('connects a bucket with the fields that its provider has', async () => {
        const bucket = {
            id: 's3', name: 'Amazon S3', fields: [
                { id: 'bucket', name: 'Bucket' }, { id: 'secretAccessKey', name: 'Secret', isSecret: true },
                { id: 'publicAddress', name: 'Public', isOptional: true }, { id: 'future', name: 'Something new', isLong: true, isOptional: true },
            ],
        };
        let accounts: unknown[] = [];
        const sent: any[] = [];
        mocks.handlers = {
            ListStorageAccounts: () => ({ accounts, providers: [...providers, bucket] }),
            CreateStorageAccount: body => {
                sent.push(body);
                if (sent.length === 1) throw rpcError('permission_denied', 'Anyone can list the files');
                const account = { id: 's3.drop', providerId: 's3', login: 'drop', links: body.links };
                accounts = [account];
                return { account };
            },
        };
        show();
        fireEvent.click(await screen.findByTestId('storage-connect-s3'));
        const field = (id: string) => screen.getByTestId(`storage-field-${id}`) as HTMLInputElement;
        const submit = screen.getByTestId('storage-form-connect') as HTMLButtonElement;
        expect(submit.disabled).toBe(true);
        expect(field('secretAccessKey').type).toBe('password');
        expect(field('future').tagName).toBe('TEXTAREA');
        expect(screen.getByLabelText('Something new')).toBe(field('future'));
        expect(screen.queryByTestId('storage-field-publicAddress')).toBeNull();
        fireEvent.change(field('bucket'), { target: { value: 'drop' } });
        fireEvent.change(field('secretAccessKey'), { target: { value: 'hidden' } });
        fireEvent.change(screen.getByTestId('storage-links'), { target: { value: '1' } });
        expect(field('publicAddress').required).toBe(false);
        fireEvent.click(submit);
        expect((await screen.findByTestId('storage-form-error')).textContent).toContain('Anyone can list the files');
        expect(field('bucket').value).toBe('drop');
        fireEvent.change(screen.getByTestId('storage-links'), { target: { value: '2' } });
        fireEvent.click(submit);
        expect((await screen.findByTestId('storage-row-drop')).textContent).toContain('Amazon S3 · Links work for 7 days');
        expect(screen.queryByTestId('storage-form')).toBeNull();
        expect(sent.map(({ links }) => links)).toEqual(['STORAGE_LINKS_PERMANENT', 'STORAGE_LINKS_EXPIRING']);
        expect(sent[1]).toMatchObject({ providerId: 's3', fields: { bucket: 'drop', secretAccessKey: 'hidden' } });
        expect(onSuccess).toHaveBeenCalledWith('Added drop');
    });

    it('says why a sign-in or a removal failed', async () => {
        mocks.handlers = {
            ListStorageAccounts: () => ({ accounts: [ada], providers }),
            CreateStorageSignIn: () => ({ signIn: { ...waiting, expiresAt: String(Date.now() + 600_000) } }),
            GetStorageSignIn: () => ({ signIn: { id: 's', state: 'STORAGE_SIGN_IN_STATE_FAILED', error: 'The code expired. Start again.' } }),
            DeleteStorageAccount: () => { throw rpcError('failed_precondition', '1 artifact is shared with this account.'); },
        };
        show();
        fireEvent.click(await screen.findByTestId('storage-connect-onedrive'));
        await screen.findByTestId('device-code');
        await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
        await waitFor(() => expect(onError).toHaveBeenCalledWith('The code expired. Start again.'));
        fireEvent.click(screen.getByTestId('storage-remove'));
        fireEvent.click(screen.getByTestId('storage-remove-confirm'));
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
