import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountsSection } from '../../../../src/react/admin/accounts/AccountsSection';

const mocks = vi.hoisted(() => {
    const request = vi.fn();
    // Stable like the real admin target, so effects keyed on it run once.
    return { request, server: { client: { request: (...args: unknown[]) => request(...args) } } };
});
vi.mock('../../../../src/react/admin/adminTarget', () => ({
    useAdminServer: () => mocks.server,
}));

const me = { id: 'github:github.com:me', provider: 'github', host: 'github.com', login: 'me', source: 'pat', isDefault: true };
const work = { id: 'github:github.com:work', provider: 'github', host: 'github.com', login: 'work', source: 'oauth', isDefault: false, needsSignIn: true };
const state = (over: object = {}) => ({ accounts: [me, work], rules: [], bindings: [], githubSignIn: true, ...over });

function route(handlers: Record<string, (body?: unknown) => unknown>) {
    mocks.request.mockImplementation(async (path: string, options?: { method?: string; body?: unknown }) => {
        const key = `${options?.method ?? 'GET'} ${path}`;
        const handler = handlers[key];
        if (!handler) throw new Error(`unexpected ${key}`);
        return handler(options?.body);
    });
}

describe('AccountsSection', () => {
    const onError = vi.fn();
    const onSuccess = vi.fn();
    beforeEach(() => { mocks.request.mockReset(); onError.mockReset(); onSuccess.mockReset(); });

    it('lists accounts with default and needs-sign-in badges, and makes one default', async () => {
        route({
            'GET /accounts': () => state(),
            'POST /accounts/github%3Agithub.com%3Awork/default': () => state({ accounts: [{ ...me, isDefault: false }, { ...work, isDefault: true }] }),
        });
        render(<AccountsSection onError={onError} onSuccess={onSuccess} />);
        await screen.findByTestId('account-row-me');
        expect(screen.getByTestId('account-row-me').textContent).toContain('Default');
        expect(screen.getByTestId('account-row-work').textContent).toContain('Needs sign-in');
        await act(async () => { fireEvent.click(screen.getByTestId('account-make-default')); });
        await waitFor(() => expect(onSuccess).toHaveBeenCalledWith('work is now the default for github.com'));
        expect(screen.getByTestId('account-row-work').textContent).toContain('Default');
    });

    it('signs in with the GitHub device flow and shows the code until approval', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        let polls = 0;
        route({
            'GET /accounts': () => state({ accounts: [] }),
            'POST /accounts/github/sign-in': () => ({ id: 's1', provider: 'github', host: 'github.com', status: { state: 'waiting', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresAt: Date.now() + 600_000 } }),
            'GET /accounts/sign-in/s1': () => (++polls < 2
                ? { id: 's1', provider: 'github', host: 'github.com', status: { state: 'waiting', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresAt: Date.now() + 600_000 } }
                : { id: 's1', provider: 'github', host: 'github.com', status: { state: 'done', account: work } }),
        });
        render(<AccountsSection onError={onError} onSuccess={onSuccess} />);
        await screen.findByTestId('accounts-github-empty');
        await act(async () => { fireEvent.click(screen.getByTestId('github-sign-in')); });
        expect(screen.getByTestId('device-code').textContent).toBe('ABCD-1234');
        expect(screen.getByTestId('device-code-link').getAttribute('href')).toBe('https://github.com/login/device');
        await act(async () => { await vi.advanceTimersByTimeAsync(4_100); });
        await waitFor(() => expect(onSuccess).toHaveBeenCalledWith('Signed in as work'));
        expect(screen.queryByTestId('device-code-panel')).toBeNull();
        vi.useRealTimers();
    });

    it('explains when GitHub sign-in is not set up and adds a token instead', async () => {
        route({
            'GET /accounts': () => state({ accounts: [], githubSignIn: false }),
            'POST /accounts/github/token': body => ({ ...me, received: body }),
        });
        render(<AccountsSection onError={onError} onSuccess={onSuccess} />);
        await screen.findByTestId('github-sign-in-unavailable');
        expect((screen.getByTestId('github-sign-in') as HTMLButtonElement).disabled).toBe(true);
        fireEvent.click(screen.getByTestId('github-add-token'));
        fireEvent.change(screen.getByTestId('github-account-token-input'), { target: { value: 'ghp_x' } });
        await act(async () => { fireEvent.click(screen.getByTestId('github-account-token-save')); });
        await waitFor(() => expect(onSuccess).toHaveBeenCalledWith('Added me'));
        expect(mocks.request).toHaveBeenCalledWith('/accounts/github/token', { method: 'POST', body: { token: 'ghp_x', host: undefined } });
    });

    it('renders empty cards when the server returns a partial state', async () => {
        route({ 'GET /accounts': () => ({}) });
        render(<AccountsSection onError={onError} onSuccess={onSuccess} />);
        expect(await screen.findByTestId('accounts-github-empty')).toBeTruthy();
    });

    it('imports GitHub CLI sign-ins and reports the ones it could not use', async () => {
        let listed = 0;
        route({
            'GET /accounts': () => (listed++ ? state({ accounts: [{ ...me, source: 'gh-cli' }] }) : state({ accounts: [], githubSignIn: false })),
            'POST /accounts/github/import-gh-cli': () => ({ imported: [{ ...me, source: 'gh-cli' }], failed: [{ host: 'github.com', login: 'old', error: 'GitHub rejected the token.' }] }),
        });
        render(<AccountsSection onError={onError} onSuccess={onSuccess} />);
        await screen.findByTestId('github-sign-in-unavailable');
        await act(async () => { fireEvent.click(screen.getByTestId('github-import-gh-cli')); });
        await waitFor(() => expect(onSuccess).toHaveBeenCalledWith('Imported me from the GitHub CLI'));
        expect(onError).toHaveBeenCalledWith('old (github.com): GitHub rejected the token.');
        expect((await screen.findByTestId('account-row-me')).textContent).toContain('Imported from GitHub CLI');
    });

    it('says when there are no GitHub CLI sign-ins to import', async () => {
        route({
            'GET /accounts': () => state({ accounts: [] }),
            'POST /accounts/github/import-gh-cli': () => ({ imported: [], failed: [] }),
        });
        render(<AccountsSection onError={onError} onSuccess={onSuccess} />);
        await screen.findByTestId('accounts-github-empty');
        await act(async () => { fireEvent.click(screen.getByTestId('github-import-gh-cli')); });
        await waitFor(() => expect(onError).toHaveBeenCalledWith(expect.stringMatching(/No GitHub CLI sign-ins found/)));
        expect(onSuccess).not.toHaveBeenCalled();
    });

    it('connects an Azure CLI account', async () => {
        route({
            'GET /accounts': () => state({ accounts: [] }),
            'GET /accounts/ado/cli-accounts': () => ({ accounts: [{ upn: 'a@contoso.test', tenant: 't', subscription: 's', isActive: true }] }),
            'POST /accounts/ado': () => ({ id: 'ado:dev.azure.com:a@contoso.test:t' }),
        });
        render(<AccountsSection onError={onError} onSuccess={onSuccess} />);
        await screen.findByTestId('accounts-ado-empty');
        await act(async () => { fireEvent.click(screen.getByTestId('azure-cli-list')); });
        await act(async () => { fireEvent.click(screen.getByTestId('azure-cli-account-add')); });
        await waitFor(() => expect(onSuccess).toHaveBeenCalledWith('Connected a@contoso.test'));
        expect(mocks.request).toHaveBeenCalledWith('/accounts/ado', { method: 'POST', body: { upn: 'a@contoso.test', tenant: 't' } });
    });

    it('edits and saves owner rules, blocking invalid patterns', async () => {
        route({
            'GET /accounts': () => state(),
            'PUT /accounts/rules': body => state({ rules: (body as { rules: unknown[] }).rules }),
        });
        render(<AccountsSection onError={onError} onSuccess={onSuccess} />);
        await screen.findByTestId('accounts-rules-card');
        fireEvent.click(screen.getByTestId('account-rule-add'));
        fireEvent.change(screen.getByTestId('account-rule-pattern'), { target: { value: 'a/b/c' } });
        expect(screen.getByRole('alert').textContent).toContain('host/owner');
        fireEvent.change(screen.getByTestId('account-rule-pattern'), { target: { value: 'github.com/microsoft' } });
        fireEvent.change(screen.getByTestId('account-rule-login'), { target: { value: 'work' } });
        await act(async () => { fireEvent.click(screen.getByText('Save')); });
        await waitFor(() => expect(onSuccess).toHaveBeenCalledWith('Account rules saved'));
        expect(mocks.request).toHaveBeenCalledWith('/accounts/rules', { method: 'PUT', body: { rules: [{ pattern: 'github.com/microsoft', login: 'work' }] } });
    });
});
