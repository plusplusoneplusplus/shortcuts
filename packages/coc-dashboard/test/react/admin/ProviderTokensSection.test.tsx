import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';

// The integration settings over SettingService: `get(keys)` answers GetSettings
// with the stored values, `update(values)` sees UpdateSettings.
const mocks = vi.hoisted(() => ({
    get: vi.fn(),
    update: vi.fn(),
}));

vi.mock('../../../src/react/api/cocClient', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../src/react/api/cocClient')>();
    const { rpcFetch } = await import('../../helpers/rpc-fetch');
    const fetch = rpcFetch({
        'SettingService/GetSettings': async req => ({ values: (await mocks.get(req.keys)) ?? {} }),
        'SettingService/UpdateSettings': async req => ({ values: (await mocks.update(req.values)) ?? {} }),
    });
    return {
        ...actual,
        getSpaCocClient: () => ({ options: { baseUrl: '', apiBasePath: '/api', fetch } }),
    };
});

const onError = vi.fn();
const onSuccess = vi.fn();

async function renderSection() {
    const { ProviderTokensSection } = await import(
        '../../../src/react/admin/ProviderTokensSection'
    );
    return render(<ProviderTokensSection onError={onError} onSuccess={onSuccess} />);
}

beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    onError.mockReset();
    onSuccess.mockReset();
});

// ── Initial load ────────────────────────────────────────────────────────────────

describe('initial load', () => {
    it('has no GitHub token field (GitHub accounts live in the Accounts section)', async () => {
        mocks.get.mockResolvedValue({ 'integrations.hasTavilyApiKey': true });

        await act(async () => { await renderSection(); });

        await waitFor(() => expect(screen.getByTestId('ado-org-url-input')).toBeInTheDocument());
        expect(screen.queryByTestId('github-token-input')).not.toBeInTheDocument();
    });

    it('pre-fills ADO org URL from saved config', async () => {
        mocks.get.mockResolvedValue({ 'integrations.adoOrgUrl': 'https://dev.azure.com/myorg' });

        await act(async () => { await renderSection(); });

        await waitFor(() => {
            const input = screen.getByTestId('ado-org-url-input') as HTMLInputElement;
            expect(input.placeholder).toBe('https://dev.azure.com/myorg');
        });
    });

    it('calls onError when load fails', async () => {
        mocks.get.mockRejectedValue(new Error('Failed to load provider config'));

        await act(async () => { await renderSection(); });

        await waitFor(() => expect(onError).toHaveBeenCalled());
    });

    it('does NOT render ADO PAT input field', async () => {
        mocks.get.mockResolvedValue({});

        await act(async () => { await renderSection(); });

        await waitFor(() => {
            expect(screen.queryByTestId('ado-token-input')).not.toBeInTheDocument();
        });
    });

    it('does NOT render ADO token visibility toggle', async () => {
        mocks.get.mockResolvedValue({});

        await act(async () => { await renderSection(); });

        await waitFor(() => {
            expect(screen.queryByTestId('ado-toggle-visibility')).not.toBeInTheDocument();
        });
    });
});


describe('ADO save', () => {
    it('saves only the ADO org URL setting (no token)', async () => {
        mocks.get.mockResolvedValue({});
        mocks.update.mockImplementation(async values => values);

        await act(async () => { await renderSection(); });

        fireEvent.change(screen.getByTestId('ado-org-url-input'), { target: { value: 'https://dev.azure.com/myorg' } });
        await act(async () => { fireEvent.click(screen.getByTestId('ado-save-button')); });

        await waitFor(() => {
            expect(mocks.update).toHaveBeenCalledWith({ 'integrations.adoOrgUrl': 'https://dev.azure.com/myorg' });
        });
    });

    it('shows success message after ADO org URL save', async () => {
        mocks.get.mockResolvedValue({});
        mocks.update.mockImplementation(async values => values);

        await act(async () => { await renderSection(); });

        fireEvent.change(screen.getByTestId('ado-org-url-input'), { target: { value: 'https://dev.azure.com/myorg' } });
        await act(async () => { fireEvent.click(screen.getByTestId('ado-save-button')); });

        await waitFor(() => expect(screen.getByTestId('ado-save-success')).toBeInTheDocument());
        expect(onSuccess).toHaveBeenCalledWith('ADO settings saved');
    });

    it('shows error message when ADO save fails', async () => {
        mocks.get.mockResolvedValue({});
        mocks.update.mockRejectedValueOnce(new Error('Bad org URL'));

        await act(async () => { await renderSection(); });

        fireEvent.change(screen.getByTestId('ado-org-url-input'), { target: { value: 'https://dev.azure.com/myorg' } });
        await act(async () => { fireEvent.click(screen.getByTestId('ado-save-button')); });

        await waitFor(() => expect(screen.getByTestId('ado-save-error')).toBeInTheDocument());
        expect(screen.getByText(/Bad org URL/)).toBeInTheDocument();
    });

    it('ADO save button is disabled when org URL is empty', async () => {
        mocks.get.mockResolvedValue({});

        await act(async () => { await renderSection(); });

        expect(screen.getByTestId('ado-save-button')).toBeDisabled();
    });
});


