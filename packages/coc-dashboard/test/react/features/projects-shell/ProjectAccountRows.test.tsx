import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { rpcFetch } from '../../../helpers/rpc-fetch';

/** SettingService on the server the rows talk to: ListAccounts and UpdateSettings (a binding). */
const mocks = vi.hoisted(() => ({
    listAccounts: vi.fn(),
    updateSettings: vi.fn(),
    baseUrls: [] as Array<string | undefined>,
}));
const fetch = rpcFetch({
    'SettingService/ListAccounts': () => mocks.listAccounts(),
    'SettingService/UpdateSettings': req => mocks.updateSettings(req) ?? {},
});
vi.mock('../../../../src/react/api/cocClient', async importOriginal => ({
    ...await importOriginal<typeof import('../../../../src/react/api/cocClient')>(),
    getCocClientFor: (baseUrl?: string) => { mocks.baseUrls.push(baseUrl); return { options: { baseUrl: baseUrl ?? '', apiBasePath: '/api', fetch } }; },
}));

import { ProjectAccountRows } from '../../../../src/react/features/projects-shell/ProjectAccountRows';

const accounts = [
    { id: 'g1', provider: 'ACCOUNT_PROVIDER_GITHUB', host: 'github.com', login: 'me', source: 'ACCOUNT_SOURCE_PAT', isDefault: true },
    { id: 'g2', provider: 'ACCOUNT_PROVIDER_GITHUB', host: 'github.com', login: 'work', source: 'ACCOUNT_SOURCE_OAUTH', isDefault: false },
    { id: 'a1', provider: 'ACCOUNT_PROVIDER_ADO', host: 'dev.azure.com', login: 'a@contoso.test', source: 'ACCOUNT_SOURCE_AZURE_CLI', isDefault: true },
];

describe('ProjectAccountRows', () => {
    beforeEach(() => { mocks.listAccounts.mockReset(); mocks.updateSettings.mockReset(); mocks.baseUrls.length = 0; fetch.calls.length = 0; });

    it('shows a picker per host on the owning server and saves a project binding', async () => {
        mocks.listAccounts.mockReturnValueOnce({ accounts, githubSignIn: true })
            .mockReturnValue({ accounts, bindings: [{ scope: 'ACCOUNT_BINDING_SCOPE_PROJECT', key: 'p1', host: 'github.com', login: 'work' }], githubSignIn: true });
        await act(async () => { render(<ProjectAccountRows projectId="p1" baseUrl="https://remote.test" />); });
        expect(mocks.baseUrls).toContain('https://remote.test');
        const select = screen.getByTestId('project-settings-account-select-github.com') as HTMLSelectElement;
        expect(select.value).toBe('');
        expect(select.options[0].text).toBe('Automatic (me)');
        expect(screen.getByTestId('project-settings-account-dev.azure.com')).toBeDefined();
        await act(async () => { fireEvent.change(select, { target: { value: 'work' } }); });
        expect(mocks.updateSettings).toHaveBeenCalledWith({
            scope: { kind: 'SETTING_SCOPE_KIND_PROJECT', id: 'p1' }, values: { 'accounts.bindings.github.com': 'work' },
        });
        expect(fetch.calls.every(c => c.url.startsWith('https://remote.test/rpc/'))).toBe(true);
        expect(select.value).toBe('work');
    });

    it('says where to add accounts when the server has none', async () => {
        mocks.listAccounts.mockReturnValue({ githubSignIn: false });
        await act(async () => { render(<ProjectAccountRows projectId="p1" />); });
        expect(screen.getByTestId('project-settings-accounts-empty').textContent).toContain('Settings, Providers');
    });
});
