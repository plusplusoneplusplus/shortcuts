import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
    request: vi.fn(),
}));

vi.mock('../../../src/react/api/cocClient', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../src/react/api/cocClient')>();
    return {
        ...actual,
        getSpaCocClient: () => ({ request: mocks.request }),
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
        mocks.request.mockResolvedValue({ providers: { github: { hasToken: true } } });

        await act(async () => { await renderSection(); });

        await waitFor(() => expect(screen.getByTestId('ado-org-url-input')).toBeInTheDocument());
        expect(screen.queryByTestId('github-token-input')).not.toBeInTheDocument();
    });

    it('pre-fills ADO org URL from saved config', async () => {
        mocks.request.mockResolvedValue({
            providers: { ado: { orgUrl: 'https://dev.azure.com/myorg' } },
        });

        await act(async () => { await renderSection(); });

        await waitFor(() => {
            const input = screen.getByTestId('ado-org-url-input') as HTMLInputElement;
            expect(input.placeholder).toBe('https://dev.azure.com/myorg');
        });
    });

    it('calls onError when load fails', async () => {
        mocks.request.mockRejectedValue(new Error('Failed to load provider config'));

        await act(async () => { await renderSection(); });

        await waitFor(() => expect(onError).toHaveBeenCalled());
    });

    it('does NOT render ADO PAT input field', async () => {
        mocks.request.mockResolvedValue({ providers: {} });

        await act(async () => { await renderSection(); });

        await waitFor(() => {
            expect(screen.queryByTestId('ado-token-input')).not.toBeInTheDocument();
        });
    });

    it('does NOT render ADO token visibility toggle', async () => {
        mocks.request.mockResolvedValue({ providers: {} });

        await act(async () => { await renderSection(); });

        await waitFor(() => {
            expect(screen.queryByTestId('ado-toggle-visibility')).not.toBeInTheDocument();
        });
    });
});


describe('ADO save', () => {
    it('calls PUT /providers/config with orgUrl only (no token)', async () => {
        mocks.request
            .mockResolvedValueOnce({ providers: {} })
            .mockResolvedValueOnce(undefined);

        await act(async () => { await renderSection(); });

        fireEvent.change(screen.getByTestId('ado-org-url-input'), { target: { value: 'https://dev.azure.com/myorg' } });
        await act(async () => { fireEvent.click(screen.getByTestId('ado-save-button')); });

        await waitFor(() => {
            const putCall = mocks.request.mock.calls.find(
                (args: unknown[]) => (args[1] as any)?.method === 'PUT'
            );
            expect(putCall).toBeDefined();
            const body = (putCall![1] as any).body;
            expect(body).toEqual({ ado: { orgUrl: 'https://dev.azure.com/myorg' } });
            expect(body.ado.token).toBeUndefined();
        });
    });

    it('shows success message after ADO org URL save', async () => {
        mocks.request
            .mockResolvedValueOnce({ providers: {} })
            .mockResolvedValueOnce(undefined);

        await act(async () => { await renderSection(); });

        fireEvent.change(screen.getByTestId('ado-org-url-input'), { target: { value: 'https://dev.azure.com/myorg' } });
        await act(async () => { fireEvent.click(screen.getByTestId('ado-save-button')); });

        await waitFor(() => expect(screen.getByTestId('ado-save-success')).toBeInTheDocument());
        expect(onSuccess).toHaveBeenCalledWith('ADO settings saved');
    });

    it('shows error message when ADO save fails', async () => {
        mocks.request
            .mockResolvedValueOnce({ providers: {} })
            .mockRejectedValueOnce(new Error('Bad org URL'));

        await act(async () => { await renderSection(); });

        fireEvent.change(screen.getByTestId('ado-org-url-input'), { target: { value: 'https://dev.azure.com/myorg' } });
        await act(async () => { fireEvent.click(screen.getByTestId('ado-save-button')); });

        await waitFor(() => expect(screen.getByTestId('ado-save-error')).toBeInTheDocument());
        expect(screen.getByText(/Bad org URL/)).toBeInTheDocument();
    });

    it('ADO save button is disabled when org URL is empty', async () => {
        mocks.request.mockResolvedValue({ providers: {} });

        await act(async () => { await renderSection(); });

        expect(screen.getByTestId('ado-save-button')).toBeDisabled();
    });
});


