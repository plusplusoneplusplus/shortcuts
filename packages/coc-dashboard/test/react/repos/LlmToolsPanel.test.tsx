import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    addToast: vi.fn(),
    preferences: {
        getRepo: vi.fn(),
        getLlmToolsConfig: vi.fn(),
        updateLlmToolsConfig: vi.fn(),
    },
}));

// One stable client: repo preference caching is keyed by the client's identity.
vi.mock('../../../src/react/api/cocClient', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../src/react/api/cocClient')>();
    const { llmToolsOptions } = await import('../../helpers/rpc-fetch');
    // `getLlmToolsConfig` fakes answer in the tool-registry shape; serve them as ListExtensions.
    type Tool = { name: string; label?: string; description?: string; enabledByDefault?: boolean; approvalGateable?: boolean; params?: unknown[] };
    type Config = { tools?: Tool[]; disabledLlmTools?: string[]; approvalRequiredLlmTools?: string[] };
    const toListed = (c: Config) => ({
        extensions: (c.tools ?? []).map(t => ({
            id: `tool:${t.name}`, kind: 'EXTENSION_KIND_LLM_TOOL', name: t.name, description: t.description ?? '',
            llmTool: { label: t.label ?? t.name, enabledByDefault: t.enabledByDefault ?? true, approvalGateable: t.approvalGateable ?? false,
                paramsKnown: t.params !== undefined, params: t.params ?? [] },
        })),
        llmToolPolicy: { disabled: c.disabledLlmTools ?? [], approvalRequired: c.approvalRequiredLlmTools ?? [] },
    });
    const client = {
        preferences: mocks.preferences,
        options: llmToolsOptions(
            async ws => toListed(await mocks.preferences.getLlmToolsConfig(ws)),
            (ws, lists) => mocks.preferences.updateLlmToolsConfig(ws, lists),
        ),
    };
    return { ...actual, getSpaCocClient: () => client };
});

vi.mock('../../../src/react/contexts/ToastContext', () => ({
    useGlobalToast: () => ({ addToast: mocks.addToast }),
}));

import { DEFAULT_APPROVAL_REQUIRED_LLM_TOOLS, LLM_TOOL_REGISTRY } from '../../../../coc/src/server/llm-tools/llm-tool-registry';
import { LlmToolsPanel } from '../../../src/react/features/repo-settings/LlmToolsPanel';
import { getSpaCocClient } from '../../../src/react/api/cocClient';
import { getRepoPreferences, peekRepoPreferences } from '../../../src/react/api/repoPreferences';

const TOOLS = [
    {
        name: 'demo_tool',
        label: 'Demo Tool',
        description: 'A demo tool with a locally declared parameter schema.',
        enabledByDefault: true,
        approvalGateable: true,
        params: [
            { name: 'title', type: 'string', required: true },
            { name: 'description', type: 'string', required: false },
            { name: 'plan', type: '{...}', required: false },
        ],
    },
    {
        name: 'tavily_web_search',
        label: 'Tavily Web Search',
        description: 'Searches the web.',
        enabledByDefault: false,
        approvalGateable: true,
        params: [],
    },
    {
        name: 'schemaless_tool',
        label: 'Schemaless Tool',
        description: 'A tool whose parameter schema is not declared locally.',
        enabledByDefault: true,
        // No params field at all -> schema unavailable.
    },
];

describe('LlmToolsPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.preferences.getLlmToolsConfig.mockResolvedValue({
            tools: TOOLS,
            disabledLlmTools: ['tavily_web_search'],
        });
        mocks.preferences.updateLlmToolsConfig.mockResolvedValue(undefined);
    });

    it('loads and renders tool config through the typed preference client', async () => {
        render(<LlmToolsPanel workspaceId="repo/a" />);

        expect(screen.getByTestId('llm-tools-loading')).toBeTruthy();
        await waitFor(() => expect(screen.getByTestId('llm-tools-panel')).toBeTruthy());

        expect(mocks.preferences.getLlmToolsConfig).toHaveBeenCalledWith('repo/a');
        expect(screen.getByText('Demo Tool')).toBeTruthy();
        expect(screen.getByText('Tavily Web Search')).toBeTruthy();
        expect((screen.getByTestId('llm-tool-toggle-demo_tool') as HTMLInputElement).checked).toBe(true);
        expect((screen.getByTestId('llm-tool-toggle-tavily_web_search') as HTMLInputElement).checked).toBe(false);
    });

    it('ignores a late tool config from the previous workspace before writing', async () => {
        let resolveOld!: (config: unknown) => void;
        mocks.preferences.getLlmToolsConfig.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
        const view = render(<LlmToolsPanel workspaceId="old-owner" />);
        view.rerender(<LlmToolsPanel workspaceId="new-owner" />);
        await waitFor(() => expect(screen.getByTestId('llm-tools-panel')).toBeTruthy());
        await act(async () => {
            resolveOld({ tools: TOOLS, disabledLlmTools: ['demo_tool', 'old-only-tool'] });
        });
        expect(screen.getByTestId('llm-tool-toggle-demo_tool')).toBeChecked();
        await act(async () => { fireEvent.click(screen.getByTestId('llm-tool-toggle-demo_tool')); });
        expect(mocks.preferences.updateLlmToolsConfig).toHaveBeenCalledWith('new-owner', {
            disabled: ['tavily_web_search', 'demo_tool'],
        });
    });

    it.each(['save_memory', 'recall_memory'])('enables %s independently through its existing toggle', async name => {
        const memoryTools = ['save_memory', 'recall_memory'].map(toolName => ({
            name: toolName, label: toolName, description: 'Memory V2 tool', enabledByDefault: false,
        }));
        const disabledLlmTools = ['tavily_web_search', 'save_memory', 'recall_memory'];
        mocks.preferences.getLlmToolsConfig.mockResolvedValue({ tools: [...TOOLS, ...memoryTools], disabledLlmTools });
        const workspaceId = `memory-opt-in-${name}`;
        render(<LlmToolsPanel workspaceId={workspaceId} />);
        await waitFor(() => expect(screen.getByTestId(`llm-tool-toggle-${name}`)).toBeTruthy());
        for (const tool of memoryTools) {
            expect((screen.getByTestId(`llm-tool-toggle-${tool.name}`) as HTMLInputElement).checked).toBe(false);
        }
        await act(async () => { fireEvent.click(screen.getByTestId(`llm-tool-toggle-${name}`)); });
        expect(mocks.preferences.updateLlmToolsConfig).toHaveBeenCalledWith(workspaceId, {
            disabled: disabledLlmTools.filter(toolName => toolName !== name),
        });
        expect((screen.getByTestId(`llm-tool-toggle-${name}`) as HTMLInputElement).checked).toBe(true);
        const other = name === 'save_memory' ? 'recall_memory' : 'save_memory';
        expect((screen.getByTestId(`llm-tool-toggle-${other}`) as HTMLInputElement).checked).toBe(false);
    });

    it('sends disabled tool overrides when a tool is turned off', async () => {
        render(<LlmToolsPanel workspaceId="repo-a" />);
        await waitFor(() => expect(screen.getByTestId('llm-tool-toggle-demo_tool')).toBeTruthy());

        await act(async () => {
            fireEvent.click(screen.getByTestId('llm-tool-toggle-demo_tool'));
        });

        expect(mocks.preferences.updateLlmToolsConfig).toHaveBeenCalledWith('repo-a', {
            disabled: ['tavily_web_search', 'demo_tool'],
        });
    });

    it.each([true, false])('invalidates shared repo preferences only when the tool mutation succeeds (%s)', async succeeds => {
        mocks.preferences.getRepo.mockResolvedValue({ disabledLlmTools: ['tavily_web_search'] });
        const client = getSpaCocClient();
        await getRepoPreferences(client, 'repo-a');
        render(<LlmToolsPanel workspaceId="repo-a" />);
        await waitFor(() => expect(screen.getByTestId('llm-tool-toggle-demo_tool')).toBeTruthy());
        if (!succeeds) mocks.preferences.updateLlmToolsConfig.mockRejectedValueOnce(new Error('save failed'));
        await act(async () => { fireEvent.click(screen.getByTestId('llm-tool-toggle-demo_tool')); });
        expect(peekRepoPreferences(client, 'repo-a')).toEqual(
            succeeds ? undefined : { disabledLlmTools: ['tavily_web_search'] },
        );
        await getRepoPreferences(client, 'repo-a');
        expect(mocks.preferences.getRepo).toHaveBeenCalledTimes(succeeds ? 2 : 1);
    });

    it('preserves explicit empty disabled-tool override arrays when enabling all tools', async () => {
        mocks.preferences.getLlmToolsConfig.mockResolvedValue({
            tools: TOOLS,
            disabledLlmTools: ['demo_tool'],
        });

        render(<LlmToolsPanel workspaceId="repo-a" />);
        await waitFor(() => expect(screen.getByTestId('llm-tool-toggle-demo_tool')).toBeTruthy());

        await act(async () => {
            fireEvent.click(screen.getByTestId('llm-tool-toggle-demo_tool'));
        });

        expect(mocks.preferences.updateLlmToolsConfig).toHaveBeenCalledWith('repo-a', {
            disabled: [],
        });
    });

    it('reverts local state and shows a toast when saving fails', async () => {
        mocks.preferences.updateLlmToolsConfig.mockRejectedValue(new Error('Save failed'));
        render(<LlmToolsPanel workspaceId="repo-a" />);
        await waitFor(() => expect(screen.getByTestId('llm-tool-toggle-demo_tool')).toBeTruthy());

        await act(async () => {
            fireEvent.click(screen.getByTestId('llm-tool-toggle-demo_tool'));
        });

        await waitFor(() => {
            expect(mocks.addToast).toHaveBeenCalledWith('Save failed', 'error');
            expect((screen.getByTestId('llm-tool-toggle-demo_tool') as HTMLInputElement).checked).toBe(true);
        });
    });

    it('shows a collapsed parameter-count affordance without raw schemas', async () => {
        render(<LlmToolsPanel workspaceId="repo-a" />);
        await waitFor(() => expect(screen.getByTestId('llm-tools-panel')).toBeTruthy());

        const toggle = screen.getByTestId('llm-tool-params-toggle-demo_tool');
        // Count is visible, but the per-parameter summary is collapsed by default.
        expect(toggle.textContent).toContain('3 parameters');
        expect(toggle.getAttribute('aria-expanded')).toBe('false');
        expect(screen.queryByTestId('llm-tool-params-demo_tool')).toBeNull();
    });

    it('expands inline to show required/optional parameter summaries on demand', async () => {
        render(<LlmToolsPanel workspaceId="repo-a" />);
        await waitFor(() => expect(screen.getByTestId('llm-tools-panel')).toBeTruthy());

        const toggle = screen.getByTestId('llm-tool-params-toggle-demo_tool');
        await act(async () => { fireEvent.click(toggle); });

        expect(toggle.getAttribute('aria-expanded')).toBe('true');
        const panel = screen.getByTestId('llm-tool-params-demo_tool');
        // Required -> `name: type*`; optional -> `name?: type`; nested stays `{...}`.
        expect(screen.getByTestId('llm-tool-param-demo_tool-title').textContent).toBe('title: string*');
        expect(screen.getByTestId('llm-tool-param-demo_tool-description').textContent).toBe('description?: string');
        expect(screen.getByTestId('llm-tool-param-demo_tool-plan').textContent).toBe('plan?: {...}');
        expect(toggle.getAttribute('aria-controls')).toBe(panel.id);
    });

    it('collapses the parameter summary again when the affordance is re-activated', async () => {
        render(<LlmToolsPanel workspaceId="repo-a" />);
        await waitFor(() => expect(screen.getByTestId('llm-tools-panel')).toBeTruthy());

        const toggle = screen.getByTestId('llm-tool-params-toggle-demo_tool');
        await act(async () => { fireEvent.click(toggle); });
        expect(screen.getByTestId('llm-tool-params-demo_tool')).toBeTruthy();

        await act(async () => { fireEvent.click(toggle); });
        expect(toggle.getAttribute('aria-expanded')).toBe('false');
        expect(screen.queryByTestId('llm-tool-params-demo_tool')).toBeNull();
    });

    it('expanding parameters does not toggle the tool enable/disable checkbox', async () => {
        render(<LlmToolsPanel workspaceId="repo-a" />);
        await waitFor(() => expect(screen.getByTestId('llm-tools-panel')).toBeTruthy());

        const checkbox = screen.getByTestId('llm-tool-toggle-demo_tool') as HTMLInputElement;
        expect(checkbox.checked).toBe(true);

        await act(async () => { fireEvent.click(screen.getByTestId('llm-tool-params-toggle-demo_tool')); });

        expect(checkbox.checked).toBe(true);
        expect(mocks.preferences.updateLlmToolsConfig).not.toHaveBeenCalled();
    });

    it('exposes the parameter affordance as a focusable native button activated by Enter and Space', async () => {
        const user = userEvent.setup();
        render(<LlmToolsPanel workspaceId="repo-a" />);
        await waitFor(() => expect(screen.getByTestId('llm-tools-panel')).toBeTruthy());

        const toggle = screen.getByTestId('llm-tool-params-toggle-demo_tool') as HTMLButtonElement;
        // Native <button> => platform-provided keyboard operability, reachable in the
        // tab order, with an accessible label/state and no hover-only dependency.
        expect(toggle.tagName).toBe('BUTTON');
        expect(toggle.disabled).toBe(false);
        expect(toggle.getAttribute('aria-hidden')).toBeNull();
        expect(toggle.getAttribute('tabindex')).not.toBe('-1');
        expect(toggle.getAttribute('aria-label')).toBe('Demo Tool: 3 parameters');
        expect(toggle.getAttribute('aria-expanded')).toBe('false');

        // Reachable via keyboard focus.
        toggle.focus();
        expect(document.activeElement).toBe(toggle);

        // Enter expands the summary without any pointer interaction.
        await user.keyboard('{Enter}');
        expect(toggle.getAttribute('aria-expanded')).toBe('true');
        expect(screen.getByTestId('llm-tool-params-demo_tool')).toBeTruthy();

        // Space collapses it again (button keeps focus across the re-render).
        expect(document.activeElement).toBe(toggle);
        await user.keyboard(' ');
        expect(toggle.getAttribute('aria-expanded')).toBe('false');
        expect(screen.queryByTestId('llm-tool-params-demo_tool')).toBeNull();
    });

    it('lays out for narrow screens: single-column grid, wrapping params, and a fit-width affordance', async () => {
        render(<LlmToolsPanel workspaceId="repo-a" />);
        await waitFor(() => expect(screen.getByTestId('llm-tools-panel')).toBeTruthy());

        // Single column by default (narrow screens), two columns only from the `sm` breakpoint up.
        const list = screen.getByTestId('llm-tools-list');
        expect(list.className).toContain('grid-cols-1');
        expect(list.className).toContain('sm:grid-cols-2');

        // The affordance hugs its content rather than stretching, and is not hover-only.
        const toggle = screen.getByTestId('llm-tool-params-toggle-demo_tool');
        expect(toggle.className).toContain('w-fit');

        // Expanded parameter tokens wrap instead of overflowing on narrow widths.
        await act(async () => { fireEvent.click(toggle); });
        expect(screen.getByTestId('llm-tool-params-demo_tool').className).toContain('flex-wrap');
    });

    it('renders a compact empty-state for tools with no parameters', async () => {
        render(<LlmToolsPanel workspaceId="repo-a" />);
        await waitFor(() => expect(screen.getByTestId('llm-tools-panel')).toBeTruthy());

        expect(screen.getByTestId('llm-tool-params-empty-tavily_web_search').textContent).toBe('No parameters');
        expect(screen.queryByTestId('llm-tool-params-toggle-tavily_web_search')).toBeNull();
    });

    it('renders a compact empty-state when a tool schema is unavailable', async () => {
        render(<LlmToolsPanel workspaceId="repo-a" />);
        await waitFor(() => expect(screen.getByTestId('llm-tools-panel')).toBeTruthy());

        expect(screen.getByTestId('llm-tool-params-empty-schemaless_tool').textContent).toBe('Parameters unavailable');
        expect(screen.queryByTestId('llm-tool-params-toggle-schemaless_tool')).toBeNull();
    });

    describe('Require approval toggle', () => {
        it.each([
            ['default', [...DEFAULT_APPROVAL_REQUIRED_LLM_TOOLS], false],
            ['unset', undefined, false],
            ['explicitly off', [], false],
            ['explicitly on', ['mcp_call'], true],
        ] as const)('shows mcp_call approval %s without disabling the tool', async (label, approvalRequiredLlmTools, checked) => {
            mocks.preferences.getLlmToolsConfig.mockResolvedValue({
                tools: [{ ...LLM_TOOL_REGISTRY.find(t => t.name === 'mcp_call')!, approvalGateable: true }],
                disabledLlmTools: [],
                approvalRequiredLlmTools,
            });
            render(<LlmToolsPanel workspaceId={`mcp-approval-${label}`} />);
            await waitFor(() => expect(screen.getByTestId('llm-tools-panel')).toBeTruthy());

            const approval = screen.getByTestId('llm-tool-approval-toggle-mcp_call') as HTMLInputElement;
            expect(approval.checked).toBe(checked);
            expect(approval.disabled).toBe(false);
            expect((screen.getByTestId('llm-tool-toggle-mcp_call') as HTMLInputElement).checked).toBe(true);
            expect(mocks.preferences.updateLlmToolsConfig).not.toHaveBeenCalled();
        });

        it('renders unchecked by default and only for gateable tools', async () => {
            render(<LlmToolsPanel workspaceId="approval-default" />);
            await waitFor(() => expect(screen.getByTestId('llm-tools-panel')).toBeTruthy());

            const toggle = screen.getByTestId('llm-tool-approval-toggle-demo_tool') as HTMLInputElement;
            expect(toggle.checked).toBe(false);
            expect(toggle.disabled).toBe(false);
            expect(screen.queryByTestId('llm-tool-approval-toggle-schemaless_tool')).toBeNull();
        });

        it('is disabled while the tool itself is off', async () => {
            render(<LlmToolsPanel workspaceId="approval-disabled-tool" />);
            await waitFor(() => expect(screen.getByTestId('llm-tools-panel')).toBeTruthy());

            expect((screen.getByTestId('llm-tool-approval-toggle-tavily_web_search') as HTMLInputElement).disabled).toBe(true);
        });

        it('reflects the saved approval list', async () => {
            mocks.preferences.getLlmToolsConfig.mockResolvedValue({
                tools: TOOLS,
                disabledLlmTools: [],
                approvalRequiredLlmTools: ['demo_tool'],
            });
            render(<LlmToolsPanel workspaceId="approval-saved" />);
            await waitFor(() => expect(screen.getByTestId('llm-tools-panel')).toBeTruthy());

            expect((screen.getByTestId('llm-tool-approval-toggle-demo_tool') as HTMLInputElement).checked).toBe(true);
        });

        it('saves only the approval list when toggled on and off', async () => {
            render(<LlmToolsPanel workspaceId="approval-save" />);
            await waitFor(() => expect(screen.getByTestId('llm-tools-panel')).toBeTruthy());

            const toggle = screen.getByTestId('llm-tool-approval-toggle-demo_tool') as HTMLInputElement;
            await act(async () => { fireEvent.click(toggle); });
            expect(mocks.preferences.updateLlmToolsConfig).toHaveBeenLastCalledWith('approval-save', { approvalRequired: ['demo_tool'] });
            expect(toggle.checked).toBe(true);

            await act(async () => { fireEvent.click(toggle); });
            expect(mocks.preferences.updateLlmToolsConfig).toHaveBeenLastCalledWith('approval-save', { approvalRequired: [] });
            expect(toggle.checked).toBe(false);
        });

        it('reverts and shows a toast when saving fails', async () => {
            mocks.preferences.updateLlmToolsConfig.mockRejectedValueOnce(new Error('nope'));
            render(<LlmToolsPanel workspaceId="approval-fail" />);
            await waitFor(() => expect(screen.getByTestId('llm-tools-panel')).toBeTruthy());

            const toggle = screen.getByTestId('llm-tool-approval-toggle-demo_tool') as HTMLInputElement;
            await act(async () => { fireEvent.click(toggle); });
            expect(toggle.checked).toBe(false);
            expect(mocks.addToast).toHaveBeenCalledWith('nope', 'error');
        });
    });
});
