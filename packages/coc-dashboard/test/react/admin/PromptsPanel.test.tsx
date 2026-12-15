/**
 * PromptsPanel — unit tests for the read-only prompts viewer panel. The
 * prompt list is ExtensionService.ListExtensions through the client's fetch,
 * answered from `mocks.admin.getPrompts`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import { CocApiError } from '../../../src/react/api/coc-client';
import { AppProvider } from '../../../src/react/contexts/AppContext';
import { PromptsPanel } from '../../../src/react/admin/PromptsPanel';

const mocks = vi.hoisted(() => ({
    admin: {
        getPrompts: vi.fn(),
        getConfig: vi.fn(),
        updateConfig: vi.fn(),
    },
}));

type PromptRecord = { id: string; title: string; group: string; source: string; description: string; text: string };

/** Answers ExtensionService.ListExtensions with the records `getPrompts` resolves to, as PROMPT extensions. */
const requests: { url: string; body: unknown }[] = [];
async function promptsFetch(url: string, init?: RequestInit): Promise<Response> {
    const raw = init?.body;
    requests.push({ url, body: raw ? JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array)) : undefined });
    if (!url.endsWith('/rpc/coc.v1.ExtensionService/ListExtensions')) {return new Response('{}', { status: 404 });}
    const records = Object.values(await mocks.admin.getPrompts() as Record<string, PromptRecord>);
    const extensions = records.map(r => ({
        id: `prompt:${r.id}`, kind: 'EXTENSION_KIND_PROMPT', name: r.title, description: r.description,
        prompt: { group: r.group, source: r.source, text: r.text },
    }));
    return new Response(JSON.stringify({ extensions }), { status: 200, headers: { 'content-type': 'application/json' } });
}

vi.mock('../../../src/react/api/cocClient', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../src/react/api/cocClient')>();
    return {
        ...actual,
        getSpaCocClient: () => ({ admin: mocks.admin, options: { baseUrl: '', apiBasePath: '/api', fetch: promptsFetch } }),
    };
});

const onError = vi.fn();

beforeEach(() => {
    vi.restoreAllMocks();
    mocks.admin.getPrompts.mockReset();
    mocks.admin.getConfig.mockReset();
    mocks.admin.updateConfig.mockReset();
    // Default: empty global prompt so the editor resolves out of its loading state.
    mocks.admin.getConfig.mockResolvedValue({ resolved: { chat: {} } });
    mocks.admin.updateConfig.mockResolvedValue({ resolved: { chat: {} } });
    onError.mockReset();
});

function renderPanel() {
    return render(
        <AppProvider>
            <PromptsPanel onError={onError} />
        </AppProvider>
    );
}

const MOCK_PROMPTS = {
    'read-only-mode': {
        id: 'read-only-mode',
        title: 'Read-only Mode',
        group: 'Pipeline',
        source: 'forge/copilot-sdk-wrapper/types.ts',
        description: 'System message blocking file edits',
        text: 'You are in read-only mode.',
    },
    'memory-security-patterns': {
        id: 'memory-security-patterns',
        title: 'Memory — Security Scanning Patterns',
        group: 'Memory',
        source: 'forge/memory/memory-security.ts',
        description: 'Injection/exfiltration patterns blocked before memory writes',
        text: 'The memory security scanning patterns.',
    },
    'follow-up-suggestions': {
        id: 'follow-up-suggestions',
        title: 'Follow-up Suggestions',
        group: 'UI',
        source: 'coc/server/suggest-follow-ups-tool.ts',
        description: 'Tool description for suggest_follow_ups',
        text: 'After completing your response, call this tool.',
    },
};

describe('PromptsPanel', () => {
    it('shows loading spinner initially', () => {
        mocks.admin.getPrompts.mockReturnValue(new Promise(() => {})); // never resolves
        renderPanel();
        expect(screen.getByTestId('prompts-loading')).toBeDefined();
        expect(screen.getByText('Loading…')).toBeDefined();
    });

    it('renders prompts grouped by category after fetch', async () => {
        mocks.admin.getPrompts.mockResolvedValue(MOCK_PROMPTS);

        await act(async () => { renderPanel(); });

        await waitFor(() => {
            expect(screen.getByTestId('prompts-panel')).toBeDefined();
        });

        // Group headings
        expect(screen.getByText('Pipeline')).toBeDefined();
        expect(screen.getByText('Memory')).toBeDefined();
        expect(screen.getByText('UI')).toBeDefined();

        // Prompt titles
        expect(screen.getByText('Read-only Mode')).toBeDefined();
        expect(screen.getByText('Memory — Security Scanning Patterns')).toBeDefined();
        expect(screen.getByText('Follow-up Suggestions')).toBeDefined();
    });

    it('reads the PROMPT extensions from ExtensionService on the Admin server', async () => {
        requests.length = 0;
        mocks.admin.getPrompts.mockResolvedValue(MOCK_PROMPTS);
        await act(async () => { renderPanel(); });
        await waitFor(() => expect(screen.getByText('Read-only Mode')).toBeDefined());
        expect(requests).toEqual([{ url: '/rpc/coc.v1.ExtensionService/ListExtensions', body: { kinds: ['EXTENSION_KIND_PROMPT'] } }]);
    });

    it('renders the page header description', async () => {
        mocks.admin.getPrompts.mockResolvedValue(MOCK_PROMPTS);

        await act(async () => { renderPanel(); });

        await waitFor(() => {
            expect(screen.getByText('Prompt Templates')).toBeDefined();
            expect(screen.getByText(/Built-in AI instructions used by CoC \(read-only\)/)).toBeDefined();
        });
    });

    it('calls onError when fetch fails', async () => {
        mocks.admin.getPrompts.mockRejectedValue(new CocApiError({ status: 500, statusText: 'Internal Server Error', url: '/admin/prompts', message: 'Internal Server Error' }));

        await act(async () => { renderPanel(); });

        await waitFor(() => {
            expect(onError).toHaveBeenCalled();
        });
    });

    it('calls onError when fetch throws', async () => {
        mocks.admin.getPrompts.mockRejectedValue(new Error('Network error'));

        await act(async () => { renderPanel(); });

        await waitFor(() => {
            expect(onError).toHaveBeenCalledWith('Network error');
        });
    });

    it('renders prompt cards with correct data-testid', async () => {
        mocks.admin.getPrompts.mockResolvedValue(MOCK_PROMPTS);

        await act(async () => { renderPanel(); });

        await waitFor(() => {
            const cards = screen.getAllByTestId('prompt-card');
            expect(cards.length).toBe(3);
        });
    });

    it('renders known prompt groups in configured order', async () => {
        mocks.admin.getPrompts.mockResolvedValue(MOCK_PROMPTS);

        await act(async () => { renderPanel(); });

        await waitFor(() => {
            expect(screen.getByText('UI')).toBeDefined();
        });

        const headings = screen.getAllByRole('heading');
        const groupHeadings = headings.filter(h =>
            ['Pipeline', 'Memory', 'UI'].includes(h.textContent ?? '')
        );
        const lastGroup = groupHeadings[groupHeadings.length - 1];
        expect(lastGroup?.textContent).toBe('UI');
    });

    it('does not show edit buttons when no built-in prompt is editable', async () => {
        mocks.admin.getPrompts.mockResolvedValue(MOCK_PROMPTS);

        await act(async () => { renderPanel(); });

        await waitFor(() => {
            expect(screen.getByText('Follow-up Suggestions')).toBeDefined();
        });
        expect(screen.queryByTestId('prompt-edit-btn')).toBeNull();
    });

    it('does not render the removed diff classification prompt', async () => {
        mocks.admin.getPrompts.mockResolvedValue(MOCK_PROMPTS);

        await act(async () => { renderPanel(); });

        await waitFor(() => {
            expect(screen.getByText('Follow-up Suggestions')).toBeDefined();
        });
        expect(screen.queryByText('Diff Classification')).toBeNull();
        expect(screen.queryByText('Diff Classification - User Prompt')).toBeNull();
    });
});

describe('PromptsPanel — Global System Prompt editor', () => {
    function shortcut(modifier: 'ctrlKey' | 'metaKey') {
        const event = new KeyboardEvent('keydown', { key: 's', [modifier]: true, cancelable: true });
        window.dispatchEvent(event);
        return event;
    }

    it.each(['ctrlKey', 'metaKey'] as const)('%s saves the global draft but never Clear', async (modifier) => {
        mocks.admin.getPrompts.mockResolvedValue(MOCK_PROMPTS);
        await act(async () => { renderPanel(); });
        const input = await screen.findByTestId('global-system-prompt-input');
        act(() => { expect(shortcut(modifier).defaultPrevented).toBe(true); });
        expect(mocks.admin.updateConfig).not.toHaveBeenCalled();
        act(() => { fireEvent.change(input, { target: { value: ' Global draft ' } }); });
        await act(async () => { expect(shortcut(modifier).defaultPrevented).toBe(true); });
        expect(mocks.admin.updateConfig).toHaveBeenCalledExactlyOnceWith({ 'chat.globalSystemPrompt': ' Global draft ' });
        act(() => { shortcut(modifier); });
        expect(mocks.admin.updateConfig).toHaveBeenCalledTimes(1);
    });

    it('locks keyboard, Save and Clear together; keeps failed draft/error for retry', async () => {
        mocks.admin.getPrompts.mockResolvedValue(MOCK_PROMPTS);
        let reject!: (error: Error) => void;
        mocks.admin.updateConfig.mockReturnValueOnce(new Promise((_resolve, rej) => { reject = rej; }));
        await act(async () => { renderPanel(); });
        const input = await screen.findByTestId('global-system-prompt-input');
        act(() => { fireEvent.change(input, { target: { value: 'retry draft' } }); });
        act(() => {
            shortcut('ctrlKey');
            shortcut('metaKey');
            fireEvent.click(screen.getByTestId('global-system-prompt-save'));
            fireEvent.click(screen.getByTestId('global-system-prompt-clear'));
        });
        expect(mocks.admin.updateConfig).toHaveBeenCalledTimes(1);
        expect(input).toBeDisabled();
        await act(async () => { reject(new Error('Prompt rejected')); });
        expect(screen.getByTestId('global-system-prompt-error')).toHaveTextContent('Prompt rejected');
        expect(input).toHaveValue('retry draft');
        expect(screen.getByTestId('global-system-prompt-save')).not.toBeDisabled();
        await act(async () => { shortcut('metaKey'); });
        expect(mocks.admin.updateConfig).toHaveBeenCalledTimes(2);
        expect(screen.queryByTestId('global-system-prompt-error')).toBeNull();
        expect(screen.getByTestId('global-system-prompt-save')).toBeDisabled();
    });

    it('loads the resolved global prompt into the editor', async () => {
        mocks.admin.getPrompts.mockResolvedValue(MOCK_PROMPTS);
        mocks.admin.getConfig.mockResolvedValue({ resolved: { chat: { globalSystemPrompt: 'Stay terse.' } } });

        await act(async () => { renderPanel(); });

        await waitFor(() => {
            const input = screen.getByTestId('global-system-prompt-input') as HTMLTextAreaElement;
            expect(input.value).toBe('Stay terse.');
        });
        expect(mocks.admin.getConfig).toHaveBeenCalled();
    });

    it('makes the cross-provider scope clear in the help text', async () => {
        mocks.admin.getPrompts.mockResolvedValue(MOCK_PROMPTS);

        await act(async () => { renderPanel(); });

        await waitFor(() => {
            expect(screen.getByText(/Copilot, Codex, and Claude/)).toBeDefined();
        });
    });

    it('keeps the built-in template list visible below the editor', async () => {
        mocks.admin.getPrompts.mockResolvedValue(MOCK_PROMPTS);
        mocks.admin.getConfig.mockResolvedValue({ resolved: { chat: { globalSystemPrompt: 'Hello' } } });

        await act(async () => { renderPanel(); });

        await waitFor(() => {
            expect(screen.getByTestId('global-system-prompt-input')).toBeDefined();
        });
        // Templates still render alongside the editor.
        expect(screen.getByText('Prompt Templates')).toBeDefined();
        expect(screen.getByText('Read-only Mode')).toBeDefined();
    });

    it('marks the editor dirty when edited and enables save', async () => {
        mocks.admin.getPrompts.mockResolvedValue(MOCK_PROMPTS);
        mocks.admin.getConfig.mockResolvedValue({ resolved: { chat: { globalSystemPrompt: 'orig' } } });

        await act(async () => { renderPanel(); });

        const saveBtn = await screen.findByTestId('global-system-prompt-save') as HTMLButtonElement;
        expect(saveBtn.disabled).toBe(true); // not dirty initially

        const input = screen.getByTestId('global-system-prompt-input');
        await act(async () => { fireEvent.change(input, { target: { value: 'orig changed' } }); });

        expect(saveBtn.disabled).toBe(false);
        expect(screen.getByText('Unsaved changes')).toBeDefined();
    });

    it('saves the edited prompt via updateConfig', async () => {
        mocks.admin.getPrompts.mockResolvedValue(MOCK_PROMPTS);

        await act(async () => { renderPanel(); });

        const input = await screen.findByTestId('global-system-prompt-input');
        await act(async () => { fireEvent.change(input, { target: { value: 'Be concise.' } }); });
        await act(async () => { fireEvent.click(screen.getByTestId('global-system-prompt-save')); });

        await waitFor(() => {
            expect(mocks.admin.updateConfig).toHaveBeenCalledWith({ 'chat.globalSystemPrompt': 'Be concise.' });
        });
        // Saving clears the dirty state.
        const saveBtn = screen.getByTestId('global-system-prompt-save') as HTMLButtonElement;
        expect(saveBtn.disabled).toBe(true);
    });

    it('clears the stored prompt via updateConfig with null', async () => {
        mocks.admin.getPrompts.mockResolvedValue(MOCK_PROMPTS);
        mocks.admin.getConfig.mockResolvedValue({ resolved: { chat: { globalSystemPrompt: 'Old prompt' } } });

        await act(async () => { renderPanel(); });

        const clearBtn = await screen.findByTestId('global-system-prompt-clear');
        await act(async () => { fireEvent.click(clearBtn); });

        await waitFor(() => {
            expect(mocks.admin.updateConfig).toHaveBeenCalledWith({ 'chat.globalSystemPrompt': null });
        });
        const input = screen.getByTestId('global-system-prompt-input') as HTMLTextAreaElement;
        expect(input.value).toBe('');
    });

    it('clears the stored value when saving an empty prompt', async () => {
        mocks.admin.getPrompts.mockResolvedValue(MOCK_PROMPTS);
        mocks.admin.getConfig.mockResolvedValue({ resolved: { chat: { globalSystemPrompt: 'something' } } });

        await act(async () => { renderPanel(); });

        const input = await screen.findByTestId('global-system-prompt-input');
        await act(async () => { fireEvent.change(input, { target: { value: '   ' } }); });
        await act(async () => { fireEvent.click(screen.getByTestId('global-system-prompt-save')); });

        await waitFor(() => {
            expect(mocks.admin.updateConfig).toHaveBeenCalledWith({ 'chat.globalSystemPrompt': null });
        });
    });

    it('displays an error when saving fails', async () => {
        mocks.admin.getPrompts.mockResolvedValue(MOCK_PROMPTS);
        mocks.admin.updateConfig.mockRejectedValue(new Error('boom'));

        await act(async () => { renderPanel(); });

        const input = await screen.findByTestId('global-system-prompt-input');
        await act(async () => { fireEvent.change(input, { target: { value: 'X' } }); });
        await act(async () => { fireEvent.click(screen.getByTestId('global-system-prompt-save')); });

        await waitFor(() => {
            expect(screen.getByTestId('global-system-prompt-error')).toBeDefined();
            expect(screen.getByText('boom')).toBeDefined();
        });
    });

    it('surfaces a load error through onError', async () => {
        mocks.admin.getPrompts.mockResolvedValue(MOCK_PROMPTS);
        mocks.admin.getConfig.mockRejectedValue(new Error('config down'));

        await act(async () => { renderPanel(); });

        await waitFor(() => {
            expect(onError).toHaveBeenCalledWith('config down');
        });
    });
});

describe('PromptsPanel fetch loop regression', () => {
    it('loads once even when the parent re-renders with a new inline onError', async () => {
        mocks.admin.getPrompts.mockResolvedValue(MOCK_PROMPTS);
        const { rerender } = render(
            <AppProvider>
                <PromptsPanel onError={msg => onError(msg)} />
            </AppProvider>
        );
        await waitFor(() => expect(mocks.admin.getPrompts).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(mocks.admin.getConfig).toHaveBeenCalledTimes(1));

        // AdminPanel passes `msg => addToast(msg, 'error')`: a new function per render.
        for (let i = 0; i < 5; i++) {
            rerender(
                <AppProvider>
                    <PromptsPanel onError={msg => onError(msg)} />
                </AppProvider>
            );
        }
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
        expect(mocks.admin.getPrompts).toHaveBeenCalledTimes(1);
        expect(mocks.admin.getConfig).toHaveBeenCalledTimes(1);
    });
});
