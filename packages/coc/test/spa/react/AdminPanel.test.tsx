import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { AppProvider, useApp } from '../../../src/server/spa/client/react/contexts/AppContext';
import { AdminPanel } from '../../../src/server/spa/client/react/admin/AdminPanel';
import {
    applyRuntimeConfigPatch,
    DASHBOARD_CONFIG_UPDATED_EVENT,
    isCommitChatLensEnabled,
} from '../../../src/server/spa/client/react/utils/config';

// Mock fetch globally
const mockFetch = vi.fn();

beforeEach(() => {
    vi.restoreAllMocks();
    mockFetch.mockReset();
    global.fetch = mockFetch;
    // AdminPanel reads the URL fragment to choose the initial Settings sub-tab.
    // Reset between tests so each one starts on the default ('ai') sub-tab.
    if (typeof window !== 'undefined') {
        window.location.hash = '';
    }
});

function renderWithProviders() {
    return render(
        <AppProvider>
            <AdminPanel />
        </AppProvider>
    );
}

/**
 * Switch the Settings page to a specific sub-tab. The Settings page renders
 * one `SettingsCard` per sub-tab (ai / chat / appearance / features /
 * integrations / advanced), so tests interacting with controls outside of
 * the default 'ai' sub-tab must call this first.
 */
async function gotoSettingsSubTab(sub: 'ai' | 'chat' | 'sentinel' | 'appearance' | 'editors' | 'features' | 'integrations' | 'providers' | 'advanced'): Promise<void> {
    await waitFor(() => expect(screen.getByTestId(`settings-subtab-${sub}`)).toBeDefined());
    await act(async () => {
        fireEvent.click(screen.getByTestId(`settings-subtab-${sub}`));
    });
}

describe('AdminPanel', () => {
    it('does not render the Admin heading', async () => {
        mockFetch.mockResolvedValue({
            ok: true,
            json: () => Promise.resolve({}),
            headers: new Headers(),
        });
        await act(async () => {
            renderWithProviders();
        });
        expect(screen.queryByRole('heading', { name: 'Admin' })).toBeNull();
    });

    it('does not render the sidebar usage stats block', async () => {
        mockFetch.mockImplementation((url: string) => {
            if (url.includes('/admin/data/stats')) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({ processCount: 42, totalBytes: 1048576 }),
                });
            }
            return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        });

        await act(async () => {
            renderWithProviders();
        });

        expect(screen.queryByTestId('stat-processes')).toBeNull();
        expect(screen.queryByTestId('stat-disk')).toBeNull();
    });

    it('renders configuration section with editable fields', async () => {
        mockFetch.mockImplementation((url: string) => {
            if (url.includes('/admin/config')) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({
                        resolved: { model: 'gpt-4', parallel: 2, timeout: 60, output: 'json' },
                        sources: { model: 'file' },
                        configFilePath: '/home/user/.coc.yaml',
                    }),
                });
            }
            return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        });

        await act(async () => {
            renderWithProviders();
        });

        await waitFor(() => {
            const modelInput = screen.getByDisplayValue('gpt-4') as HTMLInputElement;
            expect(modelInput).toBeDefined();
        });
    });

    it('renders export section with Export button', async () => {
        mockFetch.mockResolvedValue({
            ok: true,
            json: () => Promise.resolve({}),
            headers: new Headers(),
        });
        await act(async () => {
            renderWithProviders();
        });
        await act(async () => {
            fireEvent.click(screen.getByTestId('admin-tab-data'));
        });
        expect(screen.getByText('Export JSON ↓')).toBeDefined();
    });

    it('renders danger zone with wipe button', async () => {
        mockFetch.mockImplementation((url: string) => {
            if (url.includes('/admin/storage/status')) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({ backend: 'file', stats: { processes: 0, workspaces: 0 } }),
                });
            }
            return Promise.resolve({ ok: true, json: () => Promise.resolve({}), headers: new Headers() });
        });
        await act(async () => {
            renderWithProviders();
        });
        await act(async () => {
            fireEvent.click(screen.getByTestId('admin-tab-data'));
        });
        expect(screen.getByText('Danger Zone')).toBeDefined();
        expect(screen.getByText('Wipe Data')).toBeDefined();
    });

    it('wipe two-step confirm flow — shows confirm after first click', async () => {
        mockFetch.mockImplementation((url: string) => {
            if (url.includes('/admin/data/wipe-token')) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({ token: 'test-token-123' }),
                });
            }
            if (url.includes('/admin/storage/status')) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({ backend: 'file', stats: { processes: 0, workspaces: 0 } }),
                });
            }
            return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        });

        await act(async () => {
            renderWithProviders();
        });

        // Navigate to Data tab
        await act(async () => {
            fireEvent.click(screen.getByTestId('admin-tab-data'));
        });

        // Step 1: click Wipe Data
        await act(async () => {
            fireEvent.click(screen.getByText('Wipe Data'));
        });

        // Step 2: Confirm button should appear
        await waitFor(() => {
            expect(screen.getByText('Confirm Wipe')).toBeDefined();
            expect(screen.getByText('Cancel')).toBeDefined();
        });
    });

    it('wipe confirm calls DELETE with token', async () => {
        mockFetch.mockImplementation((url: string, options?: any) => {
            if (url.includes('/admin/data/wipe-token')) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({ token: 'abc' }),
                });
            }
            if (url.includes('/admin/storage/status')) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({ backend: 'file', stats: { processes: 0, workspaces: 0 } }),
                });
            }
            if (options?.method === 'DELETE') {
                expect(url).toContain('confirm=abc');
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            }
            return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        });

        await act(async () => {
            renderWithProviders();
        });

        await act(async () => {
            fireEvent.click(screen.getByTestId('admin-tab-data'));
        });

        await act(async () => {
            fireEvent.click(screen.getByText('Wipe Data'));
        });

        await waitFor(() => {
            expect(screen.getByText('Confirm Wipe')).toBeDefined();
        });

        await act(async () => {
            fireEvent.click(screen.getByText('Confirm Wipe'));
        });

        // Verify DELETE was called
        const deleteCalls = mockFetch.mock.calls.filter(
            ([_, opts]: [string, any]) => opts?.method === 'DELETE'
        );
        expect(deleteCalls.length).toBe(1);
        expect(deleteCalls[0][0]).toContain('confirm=abc');
    });

    it('renders the intent announcements toggle in the Appearance Chat Display group', async () => {
        mockFetch.mockImplementation((url: string) => {
            if (url.includes('/admin/config')) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({
                        resolved: { model: 'gpt-4', parallel: 2, timeout: 60, output: 'json', showReportIntent: false },
                        sources: { showReportIntent: 'default' },
                    }),
                });
            }
            return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        });

        await act(async () => {
            renderWithProviders();
        });

        await gotoSettingsSubTab('appearance');

        await waitFor(() => {
            expect(screen.getByText('Intent announcements')).toBeDefined();
        });

        const toggle = screen.getByTestId('toggle-show-report-intent') as HTMLInputElement;
        expect(toggle.checked).toBe(false);
        expect(toggle.closest('[data-testid="appearance-group-chat-display"]')).not.toBeNull();
    });

    it('save config with blank model omits model from payload', async () => {
        let capturedBody: any = null;
        mockFetch.mockImplementation((url: string, options?: any) => {
            if (url.includes('/admin/config') && options?.method === 'PUT') {
                capturedBody = JSON.parse(options.body);
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({
                        resolved: { parallel: 3, output: 'table' },
                        sources: {},
                    }),
                });
            }
            if (url.includes('/admin/config')) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({
                        resolved: { model: '', parallel: 3, output: 'table' },
                        sources: {},
                    }),
                });
            }
            return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        });

        await act(async () => {
            renderWithProviders();
        });

        // Wait for the AI & Execution card to load
        await waitFor(() => {
            expect(screen.getByTestId('settings-ai-execution')).toBeDefined();
        });

        // Change a field to make the card dirty (parallel already has value, just touch output)
        const parallelInput = document.getElementById('admin-config-parallel') as HTMLInputElement;
        await act(async () => {
            fireEvent.change(parallelInput, { target: { value: '4' } });
        });

        // Click the AI & Execution card Save
        await act(async () => {
            fireEvent.click(screen.getByTestId('settings-ai-execution-save'));
        });

        await waitFor(() => {
            const putCalls = mockFetch.mock.calls.filter(
                ([url, opts]: [string, any]) => url.includes('/admin/config') && opts?.method === 'PUT'
            );
            expect(putCalls.length).toBe(1);
        });

        // model must NOT be in payload when blank
        expect(capturedBody).not.toBeNull();
        expect('model' in capturedBody).toBe(false);
    });

    it('save config with non-empty model includes model in payload', async () => {
        let capturedBody: any = null;
        mockFetch.mockImplementation((url: string, options?: any) => {
            if (url.includes('/admin/config') && options?.method === 'PUT') {
                capturedBody = JSON.parse(options.body);
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({
                        resolved: { model: 'gpt-4', parallel: 2, output: 'table' },
                        sources: { model: 'file' },
                    }),
                });
            }
            if (url.includes('/admin/config')) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({
                        resolved: { model: 'gpt-4', parallel: 2, output: 'table' },
                        sources: { model: 'file' },
                    }),
                });
            }
            return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        });

        await act(async () => {
            renderWithProviders();
        });

        await waitFor(() => {
            expect(screen.getByDisplayValue('gpt-4')).toBeDefined();
        });

        // Change parallel to make the card dirty
        const parallelInput = document.getElementById('admin-config-parallel') as HTMLInputElement;
        await act(async () => {
            fireEvent.change(parallelInput, { target: { value: '5' } });
        });

        // Click the AI & Execution card Save
        await act(async () => {
            fireEvent.click(screen.getByTestId('settings-ai-execution-save'));
        });

        await waitFor(() => {
            const putCalls = mockFetch.mock.calls.filter(
                ([url, opts]: [string, any]) => url.includes('/admin/config') && opts?.method === 'PUT'
            );
            expect(putCalls.length).toBe(1);
        });

        expect(capturedBody).not.toBeNull();
        expect(capturedBody.model).toBe('gpt-4');
    });

    it('Intent toggle marks the Appearance card dirty, Save sends PUT with showReportIntent only from Appearance', async () => {
        mockFetch.mockImplementation((url: string, options?: any) => {
            if (url.includes('/admin/config') && options?.method === 'PUT') {
                const body = JSON.parse(options.body);
                expect(body).toEqual({ taskCardDensity: 'compact', historyGrouping: true, showReportIntent: true, toolCompactness: 1 });
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({
                        resolved: { showReportIntent: true },
                        sources: { showReportIntent: 'file' },
                    }),
                });
            }
            if (url.includes('/admin/config')) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({
                        resolved: { model: 'gpt-4', parallel: 2, timeout: 60, output: 'json', showReportIntent: false },
                        sources: { showReportIntent: 'default' },
                    }),
                });
            }
            return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        });

        await act(async () => {
            renderWithProviders();
        });

        await gotoSettingsSubTab('appearance');

        await waitFor(() => {
            expect(screen.getByTestId('toggle-show-report-intent')).toBeDefined();
        });

        // Toggle intent announcements — makes the Appearance card dirty
        await act(async () => {
            fireEvent.click(screen.getByTestId('toggle-show-report-intent'));
        });

        // Click Appearance card Save
        await act(async () => {
            fireEvent.click(screen.getByTestId('settings-appearance-save'));
        });

        const putCalls = mockFetch.mock.calls.filter(
            ([url, opts]: [string, any]) => url.includes('/admin/config') && opts?.method === 'PUT'
        );
        expect(putCalls.length).toBe(1);
    });

    describe('tool compactness segmented control', () => {
        function mockConfig(toolCompactness: number, sources: Record<string, string> = {}) {
            mockFetch.mockImplementation((url: string) => {
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            resolved: { toolCompactness },
                            sources,
                        }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });
        }

        it('defaults to Compact (1) when server returns no toolCompactness (regression)', async () => {
            // Bug: AdminPanel used ?? 0 (Full) while useDisplaySettings defaults to 1 (Compact).
            // When toolCompactness is absent from the server response, Compact should be selected.
            mockFetch.mockImplementation((url: string) => {
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            resolved: { model: 'gpt-4', parallel: 2 },
                            sources: {},
                        }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('appearance');
            await waitFor(() => {
                expect(screen.getByTestId('tool-compactness-compact')).toBeDefined();
            });
            const full = screen.getByTestId('tool-compactness-full') as HTMLButtonElement;
            const compact = screen.getByTestId('tool-compactness-compact') as HTMLButtonElement;
            expect(full.getAttribute('aria-pressed')).toBe('false');
            expect(compact.getAttribute('aria-pressed')).toBe('true');
        });

        it('renders segmented control with correct aria-pressed for initial value', async () => {
            mockConfig(1);
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('appearance');
            await waitFor(() => {
                expect(screen.getByTestId('tool-compactness-full')).toBeDefined();
            });
            const full = screen.getByTestId('tool-compactness-full') as HTMLButtonElement;
            const compact = screen.getByTestId('tool-compactness-compact') as HTMLButtonElement;
            const minimal = screen.getByTestId('tool-compactness-minimal') as HTMLButtonElement;
            const whisper = screen.getByTestId('tool-compactness-whisper') as HTMLButtonElement;
            expect(full.getAttribute('aria-pressed')).toBe('false');
            expect(compact.getAttribute('aria-pressed')).toBe('true');
            expect(minimal.getAttribute('aria-pressed')).toBe('false');
            expect(whisper.getAttribute('aria-pressed')).toBe('false');
        });

        it('renders Whisper button with correct aria-pressed when toolCompactness is 3', async () => {
            mockConfig(3);
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('appearance');
            await waitFor(() => {
                expect(screen.getByTestId('tool-compactness-whisper')).toBeDefined();
            });
            const whisper = screen.getByTestId('tool-compactness-whisper') as HTMLButtonElement;
            expect(whisper.getAttribute('aria-pressed')).toBe('true');
        });

        it('clicking a segment marks the Appearance card dirty, Save fires PUT with the new value', async () => {
            let capturedBody: any = null;
            mockFetch.mockImplementation((url: string, options?: any) => {
                if (url.includes('/admin/config') && options?.method === 'PUT') {
                    capturedBody = JSON.parse(options.body);
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({ resolved: { toolCompactness: 1 }, sources: {} }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });

            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('appearance');
            await waitFor(() => expect(screen.getByTestId('tool-compactness-minimal')).toBeDefined());

            // Click Minimal segment — marks the Appearance card dirty
            await act(async () => {
                fireEvent.click(screen.getByTestId('tool-compactness-minimal'));
            });

            expect((screen.getByTestId('tool-compactness-minimal') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true');

            // Click Appearance card Save
            await act(async () => {
                fireEvent.click(screen.getByTestId('settings-appearance-save'));
            });

            await waitFor(() => expect(capturedBody).not.toBeNull());
            expect(capturedBody.toolCompactness).toBe(2);
        });

        it('cancel reverts to previous value', async () => {
            mockFetch.mockImplementation((url: string) => {
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({ resolved: { toolCompactness: 1 }, sources: {} }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });

            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('appearance');
            await waitFor(() => expect(screen.getByTestId('tool-compactness-compact')).toBeDefined());

            // Click Full segment
            await act(async () => {
                fireEvent.click(screen.getByTestId('tool-compactness-full'));
            });

            expect((screen.getByTestId('tool-compactness-full') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true');

            // Click Cancel on the Appearance card
            await act(async () => {
                fireEvent.click(screen.getByTestId('settings-appearance-cancel'));
            });

            // Should revert back to compact (value 1)
            expect((screen.getByTestId('tool-compactness-compact') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true');
            expect((screen.getByTestId('tool-compactness-full') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('false');
        });

        it('renders SourceBadge for toolCompactness source', async () => {
            mockConfig(0, { toolCompactness: 'file' });
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('appearance');
            await waitFor(() => expect(screen.getByTestId('tool-compactness-full')).toBeDefined());
            expect(screen.getByText('file')).toBeDefined();
        });
    });

    describe('task card density segmented control', () => {
        function mockConfigWithDensity(taskCardDensity: string, sources: Record<string, string> = {}) {
            mockFetch.mockImplementation((url: string) => {
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            resolved: { taskCardDensity },
                            sources,
                        }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });
        }

        it('defaults to Compact when server returns no taskCardDensity', async () => {
            mockFetch.mockImplementation((url: string) => {
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            resolved: {},
                            sources: {},
                        }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('appearance');
            await waitFor(() => {
                expect(screen.getByTestId('task-card-density-compact')).toBeDefined();
            });
            const compact = screen.getByTestId('task-card-density-compact') as HTMLButtonElement;
            const dense = screen.getByTestId('task-card-density-dense') as HTMLButtonElement;
            expect(compact.getAttribute('aria-pressed')).toBe('true');
            expect(dense.getAttribute('aria-pressed')).toBe('false');
        });

        it('renders Dense button with aria-pressed true when taskCardDensity is dense', async () => {
            mockConfigWithDensity('dense');
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('appearance');
            await waitFor(() => {
                expect(screen.getByTestId('task-card-density-dense')).toBeDefined();
            });
            const dense = screen.getByTestId('task-card-density-dense') as HTMLButtonElement;
            expect(dense.getAttribute('aria-pressed')).toBe('true');
        });

        it('clicking Dense marks Appearance card dirty, Save fires PUT with taskCardDensity dense', async () => {
            let capturedBody: any = null;
            mockFetch.mockImplementation((url: string, options?: any) => {
                if (options?.method === 'PUT' && url.includes('/admin/config')) {
                    capturedBody = JSON.parse(options.body);
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({ resolved: { taskCardDensity: 'compact' }, sources: {} }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });

            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('appearance');
            await waitFor(() => expect(screen.getByTestId('task-card-density-dense')).toBeDefined());

            await act(async () => {
                fireEvent.click(screen.getByTestId('task-card-density-dense'));
            });

            expect((screen.getByTestId('task-card-density-dense') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true');

            await act(async () => {
                fireEvent.click(screen.getByTestId('settings-appearance-save'));
            });

            await waitFor(() => expect(capturedBody).not.toBeNull());
            expect(capturedBody.taskCardDensity).toBe('dense');
        });

        it('persists inline HTML previews as a global preference from Appearance', async () => {
            let capturedBody: any = null;
            mockFetch.mockImplementation((url: string, options?: any) => {
                if (options?.method === 'PATCH' && url.includes('/preferences')) {
                    capturedBody = JSON.parse(options.body);
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({ resolved: { taskCardDensity: 'compact' }, sources: {} }),
                    });
                }
                if (url.includes('/preferences')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({ theme: 'auto', reposSidebarCollapsed: false, htmlEmbed: { enabled: false } }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });

            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('appearance');
            await waitFor(() => expect(screen.getByTestId('pref-html-embed-enabled')).toBeDefined());
            capturedBody = null;

            await act(async () => {
                fireEvent.click(screen.getByTestId('pref-html-embed-enabled'));
            });
            await act(async () => {
                fireEvent.click(screen.getByTestId('settings-appearance-save'));
            });

            await waitFor(() => expect(capturedBody).not.toBeNull());
            expect(capturedBody.htmlEmbed).toEqual({ enabled: true });
        });

        it('persists prompt autocomplete AI toggles as global preferences from Appearance', async () => {
            let capturedBody: any = null;
            mockFetch.mockImplementation((url: string, options?: any) => {
                if (options?.method === 'PATCH' && url.includes('/preferences')) {
                    capturedBody = JSON.parse(options.body);
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({ resolved: { taskCardDensity: 'compact' }, sources: {} }),
                    });
                }
                if (url.includes('/preferences')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            theme: 'auto',
                            reposSidebarCollapsed: false,
                            htmlEmbed: { enabled: true },
                            promptAutocomplete: { enabled: true, ai: { enabled: false } },
                        }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });

            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('appearance');
            await waitFor(() => expect(screen.getByTestId('pref-prompt-autocomplete-ai-enabled')).toBeDefined());
            capturedBody = null;

            await act(async () => {
                fireEvent.click(screen.getByTestId('pref-prompt-autocomplete-ai-enabled'));
            });
            await act(async () => {
                fireEvent.click(screen.getByTestId('settings-appearance-save'));
            });

            await waitFor(() => expect(capturedBody).not.toBeNull());
            expect(capturedBody.promptAutocomplete).toEqual({
                enabled: true,
                ai: { enabled: true },
            });
        });

        it('cancel reverts to previous value', async () => {
            mockFetch.mockImplementation((url: string) => {
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({ resolved: { taskCardDensity: 'compact' }, sources: {} }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });

            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('appearance');
            await waitFor(() => expect(screen.getByTestId('task-card-density-compact')).toBeDefined());

            await act(async () => {
                fireEvent.click(screen.getByTestId('task-card-density-dense'));
            });

            await act(async () => {
                fireEvent.click(screen.getByTestId('settings-appearance-cancel'));
            });

            expect((screen.getByTestId('task-card-density-compact') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true');
            expect((screen.getByTestId('task-card-density-dense') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('false');
        });
    });

    describe('Relaunch Welcome Tour', () => {
        it('renders the relaunch welcome button in Settings tab', async () => {
            mockFetch.mockResolvedValue({
                ok: true,
                json: () => Promise.resolve({}),
                headers: new Headers(),
            });
            await act(async () => {
                renderWithProviders();
            });
            await gotoSettingsSubTab('advanced');
            expect(screen.getByTestId('relaunch-welcome-btn')).toBeDefined();
            expect(screen.getByText('Welcome Tour')).toBeDefined();
            expect(screen.getByText('Re-show the welcome modal and reset onboarding progress.')).toBeDefined();
        });

        it('calls PATCH /preferences with reset payload on click', async () => {
            mockFetch.mockImplementation((url: string, options?: any) => {
                if (url.includes('/preferences') && options?.method === 'PATCH') {
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });
            await act(async () => {
                renderWithProviders();
            });
            await gotoSettingsSubTab('advanced');
            // Clear calls from mount-time PATCH (e.g., settingsVisited)
            mockFetch.mockClear();
            mockFetch.mockImplementation((url: string, options?: any) => {
                if (url.includes('/preferences') && options?.method === 'PATCH') {
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });
            await act(async () => {
                fireEvent.click(screen.getByTestId('relaunch-welcome-btn'));
            });
            await waitFor(() => {
                const patchCalls = mockFetch.mock.calls.filter(
                    ([url, opts]: [string, any]) => typeof url === 'string' && url.includes('/preferences') && opts?.method === 'PATCH'
                );
                expect(patchCalls.length).toBe(1);
                const body = JSON.parse(patchCalls[0][1].body);
                expect(body).toEqual({
                    hasSeenWelcome: false,
                    onboardingProgress: {
                        hasRunWorkflow: false,
                        hasUsedChat: false,
                        settingsVisited: false,
                        dismissed: false,
                        hasCompletedTour: false,
                    },
                    dismissedTips: [],
                });
            });
        });

        it('shows success toast after successful relaunch', async () => {
            mockFetch.mockImplementation((url: string, options?: any) => {
                if (url.includes('/preferences') && options?.method === 'PATCH') {
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });
            await act(async () => {
                renderWithProviders();
            });
            await gotoSettingsSubTab('advanced');
            await act(async () => {
                fireEvent.click(screen.getByTestId('relaunch-welcome-btn'));
            });
            await waitFor(() => {
                expect(screen.getByText('Welcome tour will appear on next page load')).toBeDefined();
            });
        });

        it('shows error toast on PATCH failure', async () => {
            mockFetch.mockImplementation((url: string, options?: any) => {
                if (url.includes('/preferences') && options?.method === 'PATCH') {
                    return Promise.resolve({
                        ok: false,
                        json: () => Promise.resolve({ error: 'Server error' }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });
            await act(async () => {
                renderWithProviders();
            });
            await gotoSettingsSubTab('advanced');
            await act(async () => {
                fireEvent.click(screen.getByTestId('relaunch-welcome-btn'));
            });
            await waitFor(() => {
                expect(screen.getByText('Server error')).toBeDefined();
            });
        });

        it('shows loading state during PATCH request', async () => {
            let resolvePatch!: (value: any) => void;
            mockFetch.mockImplementation((url: string, options?: any) => {
                if (url.includes('/preferences') && options?.method === 'PATCH') {
                    return new Promise(resolve => { resolvePatch = resolve; });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });
            await act(async () => {
                renderWithProviders();
            });
            await gotoSettingsSubTab('advanced');
            const btn = screen.getByTestId('relaunch-welcome-btn');
            await act(async () => {
                fireEvent.click(btn);
            });
            // Button should be in loading state (disabled)
            expect(btn.closest('button')?.disabled || btn.getAttribute('aria-disabled') === 'true' || btn.className.includes('loading') || btn.querySelector('[class*="spinner"], [class*="animate"]') !== null).toBeTruthy();
            // Resolve the request
            await act(async () => {
                resolvePatch({ ok: true, json: () => Promise.resolve({}) });
            });
        });
    });

    describe('Settings card structure', () => {
        function mockFullConfig(extraResolved: Record<string, unknown> = {}) {
            mockFetch.mockImplementation((url: string) => {
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            resolved: {
                                model: 'gpt-4', parallel: 2, timeout: 60, output: 'json',
                                showReportIntent: false, toolCompactness: 1,
                                taskCardDensity: 'compact', historyGrouping: true,
                                terminal: { enabled: false }, notes: { enabled: false },
                                myWork: { enabled: false }, myLife: { enabled: false },
                                chat: { followUpSuggestions: { enabled: true, count: 3 }, askUser: { enabled: true } },
                                approvePermissions: false, mcpConfig: false, persist: true,
                                ...extraResolved,
                            },
                            sources: {},
                        }),
                    });
                }
                if (url.includes('/preferences')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({ theme: 'auto', reposSidebarCollapsed: false }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });
        }

        it('renders one settings card per sub-tab', async () => {
            // Settings is now split into per-sub-tab cards. Cycle through each
            // sub-tab and verify the corresponding card is mounted.
            const subTabToCard: Array<[
                'ai' | 'chat' | 'appearance' | 'features' | 'integrations' | 'advanced',
                string,
            ]> = [
                ['ai', 'settings-ai-execution'],
                ['chat', 'settings-chat'],
                ['appearance', 'settings-appearance'],
                ['features', 'settings-features'],
                ['integrations', 'settings-link-handlers'],
                ['advanced', 'settings-advanced'],
            ];
            mockFullConfig();
            await act(async () => { renderWithProviders(); });
            for (const [sub, testId] of subTabToCard) {
                await gotoSettingsSubTab(sub);
                await waitFor(() => expect(screen.getByTestId(testId)).toBeDefined());
            }
        });

        it('renders card titles for each sub-tab', async () => {
            // Each sub-tab maps to a `SettingsCard` whose `<header>` carries
            // the visible card title. We assert the title is rendered inside
            // the corresponding card (rather than e.g. the sub-tab button or
            // the breadcrumb crumb, which share the same text).
            const subTabToCard: Array<[
                'ai' | 'chat' | 'appearance' | 'features' | 'integrations' | 'advanced',
                string,
                string,
            ]> = [
                ['ai', 'settings-ai-execution', 'AI & Execution'],
                ['chat', 'settings-chat', 'Chat Experience'],
                ['appearance', 'settings-appearance', 'Appearance & Navigation'],
                ['features', 'settings-features', 'Workspace Features'],
                ['integrations', 'settings-link-handlers', 'Link handlers'],
                ['advanced', 'settings-advanced', 'Advanced & Recovery'],
            ];
            mockFullConfig();
            await act(async () => { renderWithProviders(); });
            for (const [sub, cardTestId, title] of subTabToCard) {
                await gotoSettingsSubTab(sub);
                await waitFor(() => {
                    const card = screen.getByTestId(cardTestId);
                    expect(card.textContent ?? '').toContain(title);
                });
            }
        });

        it('defaults absent HTML embeds and local file link handler to enabled', async () => {
            mockFullConfig();
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('appearance');
            await waitFor(() => {
                expect((screen.getByTestId('pref-html-embed-enabled') as HTMLInputElement).checked).toBe(true);
            });
            await gotoSettingsSubTab('integrations');
            await waitFor(() => {
                expect((screen.getByTestId('toggle-link-handler-file') as HTMLInputElement).checked).toBe(true);
            });
        });

        it('Save buttons are disabled when cards are not dirty', async () => {
            mockFullConfig();
            await act(async () => { renderWithProviders(); });
            // AI sub-tab is the default landing tab.
            await waitFor(() => expect(screen.getByTestId('settings-ai-execution-save')).toBeDefined());
            expect((screen.getByTestId('settings-ai-execution-save') as HTMLButtonElement).disabled).toBe(true);

            await gotoSettingsSubTab('chat');
            await waitFor(() => expect(screen.getByTestId('settings-chat-save')).toBeDefined());
            expect((screen.getByTestId('settings-chat-save') as HTMLButtonElement).disabled).toBe(true);

            await gotoSettingsSubTab('appearance');
            await waitFor(() => expect(screen.getByTestId('settings-appearance-save')).toBeDefined());
            expect((screen.getByTestId('settings-appearance-save') as HTMLButtonElement).disabled).toBe(true);

            await gotoSettingsSubTab('features');
            await waitFor(() => expect(screen.getByTestId('settings-features-save')).toBeDefined());
            expect((screen.getByTestId('settings-features-save') as HTMLButtonElement).disabled).toBe(true);
        });

        it('AI & Execution Save enables when model is changed', async () => {
            mockFullConfig();
            await act(async () => { renderWithProviders(); });
            await waitFor(() => expect(screen.getByDisplayValue('gpt-4')).toBeDefined());

            const modelInput = document.getElementById('admin-config-model') as HTMLInputElement;
            await act(async () => {
                fireEvent.change(modelInput, { target: { value: 'gpt-5' } });
            });
            expect((screen.getByTestId('settings-ai-execution-save') as HTMLButtonElement).disabled).toBe(false);
        });

        it('Workspace Features Save enables when a toggle is changed', async () => {
            mockFullConfig();
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('features');
            await waitFor(() => expect(screen.getByTestId('toggle-terminal-enabled')).toBeDefined());

            await act(async () => {
                fireEvent.click(screen.getByTestId('toggle-terminal-enabled'));
            });
            expect((screen.getByTestId('settings-features-save') as HTMLButtonElement).disabled).toBe(false);
        });

        it.each([
            ['Ctrl+S', { ctrlKey: true }],
            ['Command+S', { metaKey: true }],
        ])('%s saves dirty Workspace Features', async (_label, modifier) => {
            const capturedBodies: any[] = [];
            mockFetch.mockImplementation((url: string, options?: any) => {
                if (url.includes('/admin/config') && options?.method === 'PUT') {
                    capturedBodies.push(JSON.parse(options.body));
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            resolved: {
                                terminal: { enabled: false },
                                notes: { enabled: false },
                                myWork: { enabled: false },
                                myLife: { enabled: false },
                            },
                            sources: {},
                        }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });

            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('features');
            await waitFor(() => expect(screen.getByTestId('toggle-terminal-enabled')).toBeDefined());
            await act(async () => {
                fireEvent.click(screen.getByTestId('toggle-terminal-enabled'));
            });

            const event = new KeyboardEvent('keydown', {
                key: 's',
                ...modifier,
                bubbles: true,
                cancelable: true,
            });
            await act(async () => {
                window.dispatchEvent(event);
            });

            expect(event.defaultPrevented).toBe(true);
            await waitFor(() => expect(capturedBodies).toHaveLength(1));
            expect(capturedBodies[0]['terminal.enabled']).toBe(true);
        });

        it('Ctrl+S on clean Workspace Features prevents browser save without writing config', async () => {
            mockFullConfig();
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('features');
            await waitFor(() => expect(screen.getByTestId('toggle-terminal-enabled')).toBeDefined());
            mockFetch.mockClear();

            const event = new KeyboardEvent('keydown', {
                key: 's',
                ctrlKey: true,
                bubbles: true,
                cancelable: true,
            });
            window.dispatchEvent(event);

            expect(event.defaultPrevented).toBe(true);
            expect(mockFetch).not.toHaveBeenCalled();
        });

        // Regression: Ctrl/Cmd+S used to save only the Features section.
        // Every section with a Save button must save its own dirty values.
        it.each<[string, 'ai' | 'chat' | 'appearance', () => void, (writes: Array<{ url: string; body: any }>) => void]>([
            ['AI & Execution', 'ai', () => {
                fireEvent.change(document.getElementById('admin-config-model')!, { target: { value: 'gpt-5' } });
            }, writes => {
                expect(writes.some(w => w.url.includes('/admin/config') && w.body.model === 'gpt-5')).toBe(true);
            }],
            ['Chat', 'chat', () => {
                fireEvent.click(screen.getByTestId('toggle-chat-followup-enabled'));
            }, writes => {
                expect(writes.some(w => w.url.includes('/admin/config') && w.body['chat.followUpSuggestions.enabled'] === false)).toBe(true);
            }],
            ['Chat Style', 'chat', () => {
                fireEvent.change(screen.getByTestId('select-default-chat-style'), { target: { value: 'terse' } });
            }, writes => {
                expect(writes.some(w => w.url.includes('/admin/config') && w.body['features.defaultChatStyle'] === 'terse')).toBe(true);
            }],
            ['Appearance', 'appearance', () => {
                fireEvent.change(screen.getByTestId('pref-theme'), { target: { value: 'dark' } });
            }, writes => {
                expect(writes.some(w => w.url.includes('/preferences') && w.body.theme === 'dark')).toBe(true);
            }],
        ])('Ctrl+S saves dirty %s settings', async (_label, sub, makeDirty, assertSaved) => {
            const writes: Array<{ url: string; body: any }> = [];
            mockFullConfig({ features: { chatStyleSelector: true, defaultChatStyle: 'default' } });
            const baseImpl = mockFetch.getMockImplementation()!;
            mockFetch.mockImplementation((url: string, options?: any) => {
                if (options?.method && options.method !== 'GET') {
                    writes.push({ url, body: options.body ? JSON.parse(options.body) : null });
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                return baseImpl(url, options);
            });

            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab(sub);
            await waitFor(() => expect(screen.getByTestId(`settings-subtab-${sub}`).getAttribute('aria-selected')).toBe('true'));
            await act(async () => { makeDirty(); });

            const event = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true });
            await act(async () => { window.dispatchEvent(event); });

            expect(event.defaultPrevented).toBe(true);
            await waitFor(() => assertSaved(writes));
        });

        it.each(['ai', 'chat', 'appearance'] as const)('Ctrl+S on clean %s settings prevents browser save without writing', async (sub) => {
            mockFullConfig();
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab(sub);
            await waitFor(() => expect(screen.getByTestId(`settings-subtab-${sub}`).getAttribute('aria-selected')).toBe('true'));
            mockFetch.mockClear();

            const event = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true });
            window.dispatchEvent(event);

            expect(event.defaultPrevented).toBe(true);
            expect(mockFetch).not.toHaveBeenCalled();
        });

        it.each(['integrations', 'providers'] as const)('Ctrl+S on %s prevents browser save without writing', async (sub) => {
            mockFullConfig();
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab(sub);
            await waitFor(() => expect(screen.getByTestId(`settings-subtab-${sub}`).getAttribute('aria-selected')).toBe('true'));
            mockFetch.mockClear();

            const event = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true });
            window.dispatchEvent(event);

            expect(event.defaultPrevented).toBe(true);
            expect(mockFetch.mock.calls.filter(([, o]) => o?.method && o.method !== 'GET')).toHaveLength(0);
        });

        it('Ctrl+S on Advanced is left to the browser', async () => {
            mockFullConfig();
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('advanced');
            mockFetch.mockClear();

            const event = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true });
            window.dispatchEvent(event);

            expect(event.defaultPrevented).toBe(false);
            expect(mockFetch).not.toHaveBeenCalled();
        });

        // Records config writes (ignoring the mount-time onboarding PATCH);
        // `respond` controls each write's outcome.
        function recordWrites(respond: (url: string) => Promise<any> = () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) })) {
            const writes: Array<{ url: string; body: any }> = [];
            const baseImpl = mockFetch.getMockImplementation()!;
            mockFetch.mockImplementation((url: string, options?: any) => {
                if (url.includes('/admin/config') && options?.method && options.method !== 'GET') {
                    writes.push({ url, body: options.body ? JSON.parse(options.body) : null });
                    return respond(url);
                }
                if (options?.method && options.method !== 'GET') {
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                return baseImpl(url, options);
            });
            return writes;
        }

        function pressSave(modifier: KeyboardEventInit = { ctrlKey: true }): KeyboardEvent {
            const event = new KeyboardEvent('keydown', { key: 's', ...modifier, bubbles: true, cancelable: true });
            window.dispatchEvent(event);
            return event;
        }

        // Regression: Integrations has a draft feature card (Save/Cancel) but
        // the shortcut treated the section as persist-on-change and dropped it.
        it.each([
            ['Ctrl+S', { ctrlKey: true }],
            ['Command+S', { metaKey: true }],
        ])('%s saves dirty Integrations feature settings', async (_label, modifier) => {
            mockFullConfig();
            const writes = recordWrites();
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('integrations');
            await waitFor(() => expect(screen.getByTestId('toggle-kusto-enabled')).toBeDefined());
            await act(async () => { fireEvent.click(screen.getByTestId('toggle-kusto-enabled')); });

            let event!: KeyboardEvent;
            await act(async () => { event = pressSave(modifier); });

            expect(event.defaultPrevented).toBe(true);
            await waitFor(() => expect(writes).toHaveLength(1));
            expect(writes[0].url).toContain('/admin/config');
            expect(writes[0].body['kusto.enabled']).toBe(true);
            await waitFor(() => expect((screen.getByTestId('settings-tab-features-integrations-save') as HTMLButtonElement).disabled).toBe(true));
        });

        // Every UI-only control lives on Appearance, exactly once; functional
        // settings stay on their domain tabs.
        const APPEARANCE_ONLY = [
            'toggle-show-report-intent', 'tool-compactness-full', 'pref-theme', 'pref-html-embed-enabled',
            'toggle-explorer-editor-tabs-enabled', 'toggle-markdown-panel-preview-enabled', 'toggle-diff-file-picker-enabled',
            'toggle-composer-word-hint-enabled', 'toggle-chat-folders-enabled', 'toggle-sentinel-result-cards-enabled',
            'toggle-commit-chat-lens-enabled', 'toggle-repo-group-aggregated-chats-enabled',
            'toggle-schedules-in-scheduled-slide-enabled', 'toggle-vim-navigation-enabled', 'toggle-explorer-delete-enabled',
        ];
        const FUNCTIONAL_BY_TAB = {
            chat: ['toggle-chat-followup-enabled', 'toggle-chat-askuser-enabled', 'toggle-quick-ask-sidenotes-enabled', 'toggle-chat-style-selector-enabled'],
            sentinel: ['toggle-sentinel-enabled', 'toggle-sentinel-todo-categories-enabled'],
            editors: ['toggle-arxiv-paper-ingest-enabled'],
            integrations: ['toggle-kusto-enabled'],
            features: ['toggle-focused-diff-enabled', 'toggle-native-cli-sessions-enabled'],
        } as const;

        it('renders every UI-only control exactly once, on Appearance, and keeps functional settings on their tabs', async () => {
            mockFullConfig();
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('appearance');
            expect(window.location.hash).toBe('#admin/settings/appearance');
            await waitFor(() => expect(screen.getByTestId('settings-tab-features-appearance')).toBeDefined());
            for (const testId of APPEARANCE_ONLY) expect(screen.getAllByTestId(testId), testId).toHaveLength(1);
            for (const testIds of Object.values(FUNCTIONAL_BY_TAB)) {
                for (const testId of testIds) expect(screen.queryByTestId(testId), testId).toBeNull();
            }

            for (const sub of ['ai', 'chat', 'sentinel', 'editors', 'features', 'integrations'] as const) {
                await gotoSettingsSubTab(sub);
                await waitFor(() => expect(screen.getByTestId(`settings-subtab-${sub}`).getAttribute('aria-selected')).toBe('true'));
                for (const testId of APPEARANCE_ONLY) expect(screen.queryByTestId(testId), `${testId} on ${sub}`).toBeNull();
                for (const testId of FUNCTIONAL_BY_TAB[sub as keyof typeof FUNCTIONAL_BY_TAB] ?? []) {
                    expect(screen.getAllByTestId(testId), `${testId} on ${sub}`).toHaveLength(1);
                }
            }
        });

        it.each([false, true])('shows a single read-only Sentinel intro above its controls when enabled is %s', async enabled => {
            window.location.hash = '#admin/settings/sentinel';
            mockFullConfig({ sentinel: { enabled } });
            const writes = recordWrites();
            await act(async () => { renderWithProviders(); });

            const copy = 'Sentinel is your work coordinator. It tracks tasks, delegates work to the right workspace, and reports results safely.';
            const intro = await screen.findByText(copy);
            const card = screen.getByTestId('settings-tab-features-sentinel');
            expect(screen.getAllByText(copy)).toHaveLength(1);
            expect(intro.tagName).toBe('P');
            expect(intro.classList.contains('ar-page-desc')).toBe(true);
            expect(intro.nextElementSibling).toBe(card);
            expect(card.contains(intro)).toBe(false);
            expect(screen.getByTestId('toggle-sentinel-enabled')).toHaveProperty('checked', enabled);
            expect(screen.getByTestId('settings-tab-features-sentinel-save')).toHaveProperty('disabled', true);
            expect(writes).toHaveLength(0);

            await gotoSettingsSubTab('chat');
            expect(screen.queryByText(copy)).toBeNull();
            await gotoSettingsSubTab('sentinel');
            expect(screen.getAllByText(copy)).toHaveLength(1);
            expect(writes).toHaveLength(0);
        });

        it('groups Appearance into jump-navigable sections', async () => {
            window.location.hash = '#admin/settings/appearance';
            mockFullConfig();
            await act(async () => { renderWithProviders(); });
            await waitFor(() => expect(screen.getByTestId('settings-tab-features-appearance')).toBeDefined());
            const jumps = Array.from(screen.getByTestId('appearance-section-nav').querySelectorAll('button'));
            expect(jumps.map(b => b.textContent)).toEqual([
                'Theme & Layout', 'Chat Display', 'Prompt Input', 'Layout & Navigation', 'Chat Interface', 'Editors & Files',
            ]);
            const scrollIntoView = vi.fn();
            Element.prototype.scrollIntoView = scrollIntoView;
            for (const jump of jumps) {
                const targetId = jump.getAttribute('data-testid')!.replace('appearance-jump-', '');
                expect(document.getElementById(targetId), targetId).not.toBeNull();
                fireEvent.click(jump);
            }
            expect(scrollIntoView).toHaveBeenCalledTimes(jumps.length);
            expect(screen.getByTestId('toggle-show-report-intent').closest('#appearance-group-chat-display')).not.toBeNull();
            expect(screen.getByTestId('toggle-explorer-editor-tabs-enabled').closest('#appearance-group-editorFiles')).not.toBeNull();
            expect(screen.getByTestId('toggle-chat-folders-enabled').closest('#appearance-group-uiChat')).not.toBeNull();
            expect(screen.getByTestId('toggle-scope-switcher-enabled').closest('#appearance-group-uiGeneral')).not.toBeNull();
        });

        it('lands on Editors from the #admin/settings/editors deep link with only the Notes editor toggle', async () => {
            window.location.hash = '#admin/settings/editors';
            mockFullConfig();
            await act(async () => { renderWithProviders(); });
            await waitFor(() => expect(screen.getByTestId('settings-subtab-editors').getAttribute('aria-selected')).toBe('true'));
            await waitFor(() => expect(screen.getByTestId('toggle-arxiv-paper-ingest-enabled')).toBeDefined());
            expect(screen.queryByTestId('toggle-explorer-editor-tabs-enabled')).toBeNull();
        });

        it('Ctrl+S on Appearance saves both cards with their own payloads', async () => {
            mockFullConfig();
            const writes = recordWrites();
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('appearance');
            await waitFor(() => expect(screen.getByTestId('toggle-markdown-panel-preview-enabled')).toBeDefined());
            await act(async () => {
                fireEvent.click(screen.getByTestId('toggle-show-report-intent'));
                fireEvent.click(screen.getByTestId('toggle-markdown-panel-preview-enabled'));
            });

            let event!: KeyboardEvent;
            await act(async () => { event = pressSave(); });

            expect(event.defaultPrevented).toBe(true);
            await waitFor(() => expect(writes).toHaveLength(2));
            const display = writes.find(w => 'showReportIntent' in w.body)!;
            expect(display.body).toEqual({ taskCardDensity: 'compact', historyGrouping: true, showReportIntent: true, toolCompactness: 1 });
            const registry = writes.find(w => 'features.markdownPanelPreview' in w.body)!;
            expect(registry.body['features.markdownPanelPreview']).toBe(false);
            expect(registry.body['features.explorerEditorTabs']).toBe(true);
            expect(registry.body).not.toHaveProperty('features.arxivPaperIngest');
            expect(registry.body).not.toHaveProperty('chat.followUpSuggestions.enabled');
            await waitFor(() => expect((screen.getByTestId('settings-tab-features-appearance-save') as HTMLButtonElement).disabled).toBe(true));
            await waitFor(() => expect((screen.getByTestId('settings-appearance-save') as HTMLButtonElement).disabled).toBe(true));
        });

        // Regression: chat display controls left the Chat card; saving Chat must
        // send only chat behavior and keep a pending Appearance display edit.
        it('saving Chat sends only chat behavior and keeps a pending Appearance display edit', async () => {
            mockFullConfig();
            const writes = recordWrites();
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('appearance');
            await waitFor(() => expect(screen.getByTestId('tool-compactness-minimal')).toBeDefined());
            await act(async () => { fireEvent.click(screen.getByTestId('tool-compactness-minimal')); });
            await gotoSettingsSubTab('chat');
            await waitFor(() => expect(screen.getByTestId('toggle-chat-askuser-enabled')).toBeDefined());
            await act(async () => { fireEvent.click(screen.getByTestId('toggle-chat-askuser-enabled')); });
            await act(async () => { pressSave(); });

            await waitFor(() => expect(writes).toHaveLength(1));
            expect(writes[0].body).toEqual({
                'chat.followUpSuggestions.enabled': true,
                'chat.followUpSuggestions.count': 3,
                'chat.askUser.enabled': false,
            });
            await gotoSettingsSubTab('appearance');
            await waitFor(() => expect(screen.getByTestId('tool-compactness-minimal').getAttribute('aria-pressed')).toBe('true'));
            expect((screen.getByTestId('settings-appearance-save') as HTMLButtonElement).disabled).toBe(false);
        });

        it.each([
            ['explorer editor', 'toggle-explorer-editor-tabs-enabled'],
            ['composer word hint', 'toggle-composer-word-hint-enabled'],
            ['sentinel result cards', 'toggle-sentinel-result-cards-enabled'],
        ])('Features search for "%s" links to the Appearance tab', async (query, testId) => {
            mockFullConfig();
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('features');
            await waitFor(() => expect(screen.getByTestId('feature-search-input')).toBeDefined());
            await act(async () => {
                fireEvent.change(screen.getByTestId('feature-search-input'), { target: { value: query } });
            });
            const link = screen.getByTestId(`feature-search-link-${testId}`);
            expect(link.textContent).toBe('in Appearance');
            expect(link.getAttribute('href')).toBe('#admin/settings/appearance');
            expect(screen.queryByTestId(testId)).toBeNull();
            await act(async () => { fireEvent.click(link); });
            await waitFor(() => expect(screen.getByTestId('settings-subtab-appearance').getAttribute('aria-selected')).toBe('true'));
            await waitFor(() => expect(screen.getAllByTestId(testId)).toHaveLength(1));
        });

        // Regression: multi-card sections must save the feature card too.
        it('Ctrl+S on AI & Execution saves both the section card and its feature card', async () => {
            mockFullConfig();
            const writes = recordWrites();
            await act(async () => { renderWithProviders(); });
            await waitFor(() => expect(screen.getByTestId('toggle-ralph-enabled')).toBeDefined());
            await act(async () => {
                fireEvent.change(document.getElementById('admin-config-model')!, { target: { value: 'gpt-5' } });
                fireEvent.click(screen.getByTestId('toggle-ralph-enabled'));
            });

            await act(async () => { pressSave(); });

            await waitFor(() => expect(writes).toHaveLength(2));
            expect(writes.some(w => w.body.model === 'gpt-5')).toBe(true);
            expect(writes.some(w => w.body['ralph.enabled'] === true)).toBe(true);
        });

        it('Ctrl+S on AI & Execution saves only the dirty feature card', async () => {
            mockFullConfig();
            const writes = recordWrites();
            await act(async () => { renderWithProviders(); });
            await waitFor(() => expect(screen.getByTestId('toggle-ralph-enabled')).toBeDefined());
            await act(async () => { fireEvent.click(screen.getByTestId('toggle-ralph-enabled')); });

            await act(async () => { pressSave(); });

            await waitFor(() => expect(writes).toHaveLength(1));
            expect(writes[0].body['ralph.enabled']).toBe(true);
            expect(writes[0].body).not.toHaveProperty('model');
        });

        it('Ctrl+S failure keeps the Integrations draft and shows the error', async () => {
            mockFullConfig();
            const writes = recordWrites(() => Promise.resolve({
                ok: false, status: 500, statusText: 'Internal Server Error',
                json: () => Promise.resolve({ error: 'disk full' }),
                text: () => Promise.resolve(JSON.stringify({ error: 'disk full' })),
                headers: new Headers(),
            }));
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('integrations');
            await waitFor(() => expect(screen.getByTestId('toggle-kusto-enabled')).toBeDefined());
            await act(async () => { fireEvent.click(screen.getByTestId('toggle-kusto-enabled')); });

            await act(async () => { pressSave(); });

            await waitFor(() => expect(writes).toHaveLength(1));
            await waitFor(() => expect(screen.getByText(/disk full/)).toBeDefined());
            expect((screen.getByTestId('toggle-kusto-enabled') as HTMLInputElement).checked).toBe(true);
            expect((screen.getByTestId('settings-tab-features-integrations-save') as HTMLButtonElement).disabled).toBe(false);
        });

        it('repeated Ctrl+S while an Integrations save is in flight writes once', async () => {
            mockFullConfig();
            let release!: () => void;
            const writes = recordWrites(() => new Promise(resolve => {
                release = () => resolve({ ok: true, json: () => Promise.resolve({}) });
            }));
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('integrations');
            await waitFor(() => expect(screen.getByTestId('toggle-kusto-enabled')).toBeDefined());
            await act(async () => { fireEvent.click(screen.getByTestId('toggle-kusto-enabled')); });

            await act(async () => { pressSave(); });
            await waitFor(() => expect(writes).toHaveLength(1));
            let second!: KeyboardEvent;
            await act(async () => { second = pressSave(); });
            expect(second.defaultPrevented).toBe(true);
            expect(writes).toHaveLength(1);

            await act(async () => { release(); });
            await waitFor(() => expect((screen.getByTestId('settings-tab-features-integrations-save') as HTMLButtonElement).disabled).toBe(true));
            expect(writes).toHaveLength(1);
        });

        // Teams-only feature settings live on Connectors → Teams, next to the
        // connection card, and nowhere on Configure → Settings.
        const TEAMS_TOGGLES = [
            'toggle-teams-bridge-observability-enabled',
            'toggle-teams-ai-answer-relay-enabled',
            'toggle-teams-message-reaction-enabled',
            'toggle-teams-ic3-own-commands-enabled',
            'select-teams-ic3-command-workspace',
        ];
        const INTEGRATIONS_TOGGLES = [
            'toggle-kusto-enabled', 'toggle-mcp-oauth-enabled',
            'toggle-bot-managed-conversations-enabled', 'toggle-work-items-sync-enabled',
        ];

        // The real connection card needs a well-formed status; it is only read.
        function mockTeamsStatus(): void {
            const baseImpl = mockFetch.getMockImplementation()!;
            mockFetch.mockImplementation((url: string, options?: any) => url.includes('/messaging/teams/status')
                ? Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({
                        enabled: false, status: 'disconnected', error: null, authStatus: 'authenticated',
                        oauthAvailable: true, teamsOAuthAvailable: true, serverUrl: 'https://example.test/teams',
                        teamName: 'Engineering', channelName: 'General', botName: 'CoC',
                    }),
                })
                : baseImpl(url, options));
        }

        async function gotoTeamsPage(): Promise<void> {
            await waitFor(() => expect(screen.getByTestId('admin-tab-messaging')).toBeDefined());
            await act(async () => { fireEvent.click(screen.getByTestId('admin-tab-messaging')); });
            await waitFor(() => expect(screen.getByTestId('settings-tab-features-teams')).toBeDefined());
        }

        it('renders every Teams feature control exactly once on Connectors → Teams', async () => {
            mockFullConfig();
            mockTeamsStatus();
            await act(async () => { renderWithProviders(); });
            for (const sub of ['ai', 'chat', 'appearance', 'editors', 'features', 'providers', 'integrations', 'advanced'] as const) {
                await gotoSettingsSubTab(sub);
                for (const id of TEAMS_TOGGLES) expect(screen.queryByTestId(id), `${sub}:${id}`).toBeNull();
                if (sub !== 'integrations') continue;
                for (const id of INTEGRATIONS_TOGGLES) expect(screen.getAllByTestId(id), id).toHaveLength(1);
                expect(screen.getByTestId('settings-link-handlers')).toBeDefined();
            }

            await gotoTeamsPage();
            expect(window.location.hash).toBe('#admin/messaging');
            expect(screen.getByTestId('admin-tab-messaging').textContent).toContain('Teams');
            const card = screen.getByTestId('settings-tab-features-teams');
            expect(card.textContent).toContain('Teams features');
            // TeamsConnectionCard (which hosts the IC3 card) is lazy-loaded; slow CI runners can take
            // longer than the default 1s to resolve the chunk.
            expect((await screen.findByTestId('teams-ic3-status', {}, { timeout: 10_000 })).textContent).toContain('IC3 connectivity');
            await waitFor(() => expect(screen.getByTestId('teams-connection-card')).toBeDefined(), { timeout: 10_000 });
            const overview = screen.getByRole('region', { name: 'Teams status' });
            const configuration = screen.getByTestId('teams-connection-card');
            expect(overview.contains(screen.getByTestId('teams-ic3-status'))).toBe(true);
            expect(overview.contains(screen.getByTestId('teams-bridge-status'))).toBe(true);
            expect(overview.compareDocumentPosition(configuration) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
            expect(configuration.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
            for (const id of TEAMS_TOGGLES.filter(id => id.startsWith('toggle-'))) expect(screen.getAllByTestId(id), id).toHaveLength(1);
            for (const id of INTEGRATIONS_TOGGLES) expect(screen.queryByTestId(id), id).toBeNull();
            for (const id of ['toggle-teams-bridge-observability-enabled', 'toggle-teams-message-reaction-enabled']) {
                expect(screen.getByTestId(id).closest('.ar-row')?.textContent, id).toContain('Experimental');
            }
            expect((screen.getByTestId('toggle-teams-ai-answer-relay-enabled') as HTMLInputElement).checked).toBe(true);
            expect((screen.getByTestId('toggle-teams-message-reaction-enabled') as HTMLInputElement).checked).toBe(false);
            expect((screen.getByTestId('toggle-teams-ic3-own-commands-enabled') as HTMLInputElement).checked).toBe(false);
            expect(card.textContent).toContain('Teams @coc <prompt> messages share one Ask conversation per Teams chat');
            expect(screen.queryByTestId('select-teams-ic3-own-command-region')).toBeNull();
            expect(screen.getByLabelText('IC3 region')).toBeDefined();
            expect(screen.queryByTestId('select-teams-ic3-command-workspace')).toBeNull();
            expect(screen.getAllByTestId('select-teams-routing-workspace')).toHaveLength(1);
            await act(async () => { fireEvent.click(screen.getByTestId('toggle-teams-ic3-own-commands-enabled')); });
            expect(screen.queryByTestId('select-teams-ic3-command-workspace')).toBeNull();
            expect(screen.getAllByTestId('select-teams-routing-workspace')).toHaveLength(1);
        });

        it('links Features search results for Teams settings to Connectors → Teams', async () => {
            mockFullConfig();
            mockTeamsStatus();
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('features');
            await act(async () => {
                fireEvent.change(screen.getByTestId('feature-search-input'), { target: { value: 'Teams message reaction' } });
            });
            const link = screen.getByTestId('feature-search-link-toggle-teams-message-reaction-enabled');
            expect(link.getAttribute('href')).toBe('#admin/messaging');
            expect(link.textContent).toBe('in Teams');
            expect(screen.queryByTestId('toggle-teams-message-reaction-enabled')).toBeNull();
            await act(async () => { fireEvent.click(link); });
            await waitFor(() => expect(screen.getByTestId('settings-tab-features-teams')).toBeDefined());
            expect(window.location.hash).toBe('#admin/messaging');
            expect(screen.getAllByTestId('toggle-teams-message-reaction-enabled')).toHaveLength(1);
        });

        it('saves only Teams feature keys from the Teams page, keeping other drafts pending', async () => {
            mockFullConfig({ features: { teamsAiAnswerRelay: false } });
            mockTeamsStatus();
            const writes = recordWrites();
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('integrations');
            await waitFor(() => expect(screen.getByTestId('toggle-kusto-enabled')).toBeDefined());
            await act(async () => { fireEvent.click(screen.getByTestId('toggle-kusto-enabled')); });

            await gotoTeamsPage();
            expect((screen.getByTestId('toggle-teams-ai-answer-relay-enabled') as HTMLInputElement).checked).toBe(false);
            expect((screen.getByTestId('settings-tab-features-teams-save') as HTMLButtonElement).disabled).toBe(true);
            await act(async () => { fireEvent.click(screen.getByTestId('toggle-teams-message-reaction-enabled')); });
            const event = await act(async () => pressSave());

            expect(event.defaultPrevented).toBe(true);
            await waitFor(() => expect(writes).toHaveLength(1));
            expect(writes[0].url).toContain('/admin/config');
            expect(writes[0].body).toEqual({
                'features.teamsBridgeObservability': false,
                'features.teamsAiAnswerRelay': false,
                'features.teamsMessageReaction': true,
                'features.teamsOutboundCompliance': false,
                'teamsOutboundCompliance.prompt': '',
                'teamsRouting.workspaceId': '',
                'features.teamsIc3OwnCommands': false,
                'teamsIc3OwnCommands.workspaceId': '',
                'features.teamsReactionDelegation': false,
                'teamsReactionDelegation.workspaceId': '',
                'teamsReactionDelegation.dispatcherSkill': '',
            });
            await waitFor(() => expect((screen.getByTestId('settings-tab-features-teams-save') as HTMLButtonElement).disabled).toBe(true));

            await act(async () => { fireEvent.click(screen.getByTestId('settings-nav-configure')); });
            await gotoSettingsSubTab('integrations');
            expect((screen.getByTestId('toggle-kusto-enabled') as HTMLInputElement).checked).toBe(true);
            expect((screen.getByTestId('settings-tab-features-integrations-save') as HTMLButtonElement).disabled).toBe(false);
            expect(writes).toHaveLength(1);
        });

        // Browser-related registry settings live on the existing Admin →
        // Browser page and nowhere on Configure → Settings or Teams.
        const BROWSER_TOGGLES = [
            'toggle-browser-control-enabled',
            'toggle-browser-annotation-enabled',
            'toggle-sensitive-input-enabled',
            'toggle-html-page-tab-enabled',
            'toggle-browser-tab-shortcuts-enabled',
        ];

        async function gotoBrowserPage(): Promise<void> {
            await waitFor(() => expect(screen.getByTestId('admin-tab-browser')).toBeDefined());
            await act(async () => { fireEvent.click(screen.getByTestId('admin-tab-browser')); });
            await waitFor(() => expect(screen.getByTestId('settings-tab-features-browser')).toBeDefined());
        }

        it('renders every browser setting exactly once, on Admin → Browser', async () => {
            mockFullConfig({ canvas: { enabled: true } });
            mockTeamsStatus();
            await act(async () => { renderWithProviders(); });
            // Unrelated tabs keep their own rows.
            await gotoSettingsSubTab('features');
            expect(screen.getAllByTestId('toggle-canvas-enabled')).toHaveLength(1);
            await gotoSettingsSubTab('appearance');
            expect(screen.getAllByTestId('toggle-panel-tab-reordering-enabled')).toHaveLength(1);
            expect(screen.getAllByTestId('pref-html-embed-enabled')).toHaveLength(1);
            for (const sub of ['ai', 'chat', 'sentinel', 'appearance', 'editors', 'features', 'providers', 'integrations', 'advanced'] as const) {
                await gotoSettingsSubTab(sub);
                for (const id of BROWSER_TOGGLES) expect(screen.queryByTestId(id), `${sub}:${id}`).toBeNull();
                expect(screen.queryByTestId('desktop-browser-preferences'), sub).toBeNull();
            }
            await gotoTeamsPage();
            for (const id of BROWSER_TOGGLES) expect(screen.queryByTestId(id), id).toBeNull();

            await gotoBrowserPage();
            expect(window.location.hash).toBe('#admin/browser');
            for (const id of BROWSER_TOGGLES) expect(screen.getAllByTestId(id), id).toHaveLength(1);
            for (const id of TEAMS_TOGGLES) expect(screen.queryByTestId(id), id).toBeNull();
            expect(screen.getByTestId('browser-group-browserAutomation').textContent).toContain('AI Browser Control');
            expect(screen.getByTestId('browser-group-browserPages').textContent).toContain('Pages & Previews');
            for (const id of ['toggle-browser-control-enabled', 'toggle-sensitive-input-enabled']) {
                expect(screen.getByTestId('browser-group-browserAutomation').contains(screen.getByTestId(id)), id).toBe(true);
                expect(screen.getByTestId(id).closest('.ar-row')?.textContent, id).toContain('Experimental');
            }
            expect(screen.getByTestId('browser-group-browserPages').contains(screen.getByTestId('toggle-html-page-tab-enabled'))).toBe(true);
            // Defaults and absent-key fallbacks are unchanged.
            expect((screen.getByTestId('toggle-browser-control-enabled') as HTMLInputElement).checked).toBe(false);
            expect((screen.getByTestId('toggle-sensitive-input-enabled') as HTMLInputElement).checked).toBe(false);
            expect((screen.getByTestId('toggle-html-page-tab-enabled') as HTMLInputElement).checked).toBe(true);
            // Outside the desktop shell the desktop-installation card is an
            // availability notice, never server-backed controls.
            expect(screen.getByTestId('desktop-browser-unavailable')).toBeDefined();
            expect(screen.queryByLabelText('Default browser engine')).toBeNull();
            expect(screen.getByTestId('browser-section-nav')).toBeDefined();
        });

        it('links Features search results for browser settings to Admin → Browser', async () => {
            mockFullConfig();
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('features');
            await act(async () => {
                fireEvent.change(screen.getByTestId('feature-search-input'), { target: { value: 'Browser control' } });
            });
            const link = screen.getByTestId('feature-search-link-toggle-browser-control-enabled');
            expect(link.getAttribute('href')).toBe('#admin/browser');
            expect(link.textContent).toBe('in Browser');
            expect(screen.queryByTestId('toggle-browser-control-enabled')).toBeNull();
            await act(async () => {
                fireEvent.change(screen.getByTestId('feature-search-input'), { target: { value: 'HTML page tabs' } });
            });
            expect(screen.getByTestId('feature-search-link-toggle-html-page-tab-enabled').getAttribute('href')).toBe('#admin/browser');
            await act(async () => { fireEvent.click(screen.getByTestId('feature-search-link-toggle-html-page-tab-enabled')); });
            await waitFor(() => expect(screen.getByTestId('settings-tab-features-browser')).toBeDefined());
            expect(window.location.hash).toBe('#admin/browser');
            expect(screen.getAllByTestId('toggle-html-page-tab-enabled')).toHaveLength(1);
        });

        it.each([
            ['toggle-browser-frame-control-enabled', 'framesEnabled'],
            ['toggle-browser-rich-paste-enabled', 'richPasteEnabled'],
            ['toggle-browser-background-control-enabled', 'backgroundEnabled'],
            ['toggle-browser-annotation-enabled', 'annotationEnabled'],
            ['toggle-browser-tab-shortcuts-enabled', 'browserTabShortcuts'],
        ])('shows %s on by default and off when saved false', async (testId, field) => {
            const saved = (value?: false) => field === 'browserTabShortcuts'
                ? { browserControl: { enabled: true }, features: value === false ? { [field]: false } : {} }
                : { browserControl: value === false ? { enabled: true, [field]: false } : { enabled: true } };
            mockFullConfig(saved());
            let unmount!: () => void;
            await act(async () => { ({ unmount } = renderWithProviders()); });
            await gotoBrowserPage();
            expect((screen.getByTestId(testId) as HTMLInputElement).checked).toBe(true);
            unmount();

            mockFullConfig(saved(false));
            await act(async () => { renderWithProviders(); });
            await gotoBrowserPage();
            expect((screen.getByTestId(testId) as HTMLInputElement).checked).toBe(false);
        });

        it('saves annotation opt-out independently of AI browser control', async () => {
            mockFullConfig();
            const writes = recordWrites();
            await act(async () => { renderWithProviders(); });
            await gotoBrowserPage();
            const toggle = screen.getByTestId('toggle-browser-annotation-enabled') as HTMLInputElement;
            expect(toggle.checked).toBe(true);
            expect(toggle.disabled).toBe(false);
            expect((screen.getByTestId('toggle-browser-control-enabled') as HTMLInputElement).checked).toBe(false);
            await act(async () => { fireEvent.click(toggle); });
            await act(async () => { fireEvent.click(screen.getByTestId('settings-tab-features-browser-save')); });
            await waitFor(() => expect(writes).toHaveLength(1));
            expect(writes[0].body).toMatchObject({
                'browserControl.annotationEnabled': false,
                'browserControl.enabled': false,
            });
        });

        it('saves only browser feature keys from the Browser page with Ctrl+S, keeping other drafts pending', async () => {
            // An explicit opt-out survives the move and is re-sent unchanged.
            mockFullConfig({ features: { htmlPageTab: false } });
            const writes = recordWrites();
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('appearance');
            await waitFor(() => expect(screen.getByTestId('toggle-panel-tab-reordering-enabled')).toBeDefined());
            await act(async () => { fireEvent.click(screen.getByTestId('toggle-panel-tab-reordering-enabled')); });

            await gotoBrowserPage();
            expect((screen.getByTestId('toggle-html-page-tab-enabled') as HTMLInputElement).checked).toBe(false);
            expect((screen.getByTestId('settings-tab-features-browser-save') as HTMLButtonElement).disabled).toBe(true);
            await act(async () => { fireEvent.click(screen.getByTestId('toggle-browser-control-enabled')); });
            expect((screen.getByTestId('settings-tab-features-browser-save') as HTMLButtonElement).disabled).toBe(false);
            const event = await act(async () => pressSave());

            expect(event.defaultPrevented).toBe(true);
            await waitFor(() => expect(writes).toHaveLength(1));
            expect(writes[0].url).toContain('/admin/config');
            expect(writes[0].body).toEqual({
                'browserControl.enabled': true,
                'browserControl.framesEnabled': true,
                'browserControl.richPasteEnabled': true,
                'browserControl.backgroundEnabled': true,
                'browserControl.navigationApprovalEnabled': true,
                'browserControl.humanTakeoverEnabled': false,
                'browserControl.cursorOverlayEnabled': true,
                'browserControl.demoRecordingEnabled': false,
                'browserControl.annotationEnabled': true,
                'features.htmlPageTab': false,
                'features.browserTabShortcuts': true,
                'features.chatScopedBrowserTabs': false,
                'features.browserFavorites': false,
                'features.browserSearchEngine': 'off',
                'features.sensitiveInput': false,
            });
            await waitFor(() => expect((screen.getByTestId('settings-tab-features-browser-save') as HTMLButtonElement).disabled).toBe(true));

            await act(async () => { fireEvent.click(screen.getByTestId('settings-nav-configure')); });
            await gotoSettingsSubTab('appearance');
            expect((screen.getByTestId('settings-tab-features-appearance-save') as HTMLButtonElement).disabled).toBe(false);
            expect(writes).toHaveLength(1);
        });

        it('cancel on the Browser page reverts only browser feature drafts', async () => {
            mockFullConfig();
            const writes = recordWrites();
            await act(async () => { renderWithProviders(); });
            await gotoBrowserPage();
            await act(async () => { fireEvent.click(screen.getByTestId('toggle-sensitive-input-enabled')); });
            await act(async () => { fireEvent.click(screen.getByTestId('settings-tab-features-browser-cancel')); });
            expect((screen.getByTestId('toggle-sensitive-input-enabled') as HTMLInputElement).checked).toBe(false);
            expect((screen.getByTestId('settings-tab-features-browser-save') as HTMLButtonElement).disabled).toBe(true);
            expect(writes).toHaveLength(0);
        });

        // Regression: the AI Provider page has a draft Save/Cancel card.
        it.each([
            ['Ctrl+S', { ctrlKey: true }],
            ['Command+S', { metaKey: true }],
        ])('%s saves the dirty AI Provider page', async (_label, modifier) => {
            mockFullConfig({ claude: { enabled: false }, defaultProvider: 'copilot' });
            const writes = recordWrites();
            await act(async () => { renderWithProviders(); });
            await act(async () => { fireEvent.click(screen.getByTestId('admin-tab-agents')); });
            await waitFor(() => expect(screen.getByTestId('toggle-claude-enabled')).toBeDefined());
            await act(async () => { fireEvent.click(screen.getByTestId('toggle-claude-enabled')); });

            let event!: KeyboardEvent;
            await act(async () => { event = pressSave(modifier); });

            expect(event.defaultPrevented).toBe(true);
            await waitFor(() => expect(writes).toHaveLength(1));
            expect(writes[0].body['claude.enabled']).toBe(true);
        });

        it('Ctrl+S on a clean AI Provider page prevents browser save without writing', async () => {
            mockFullConfig();
            const writes = recordWrites();
            await act(async () => { renderWithProviders(); });
            await act(async () => { fireEvent.click(screen.getByTestId('admin-tab-agents')); });
            await waitFor(() => expect(screen.getByTestId('toggle-claude-enabled')).toBeDefined());

            const event = pressSave();

            expect(event.defaultPrevented).toBe(true);
            expect(writes).toHaveLength(0);
        });

        it('Ctrl+S on an action-only admin page is left to the browser', async () => {
            mockFullConfig();
            await act(async () => { renderWithProviders(); });
            await act(async () => { fireEvent.click(screen.getByTestId('admin-tab-data')); });

            expect(pressSave().defaultPrevented).toBe(false);
        });

        it('Features card Save sends PUT with all feature flags', async () => {
            let capturedBody: any = null;
            mockFetch.mockImplementation((url: string, options?: any) => {
                if (url.includes('/admin/config') && options?.method === 'PUT') {
                    capturedBody = JSON.parse(options.body);
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            resolved: { terminal: { enabled: false }, notes: { enabled: false }, myWork: { enabled: false }, myLife: { enabled: false } },
                            sources: {},
                        }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });

            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('features');
            await waitFor(() => expect(screen.getByTestId('toggle-terminal-enabled')).toBeDefined());

            await act(async () => {
                fireEvent.click(screen.getByTestId('toggle-terminal-enabled'));
            });

            await act(async () => {
                fireEvent.click(screen.getByTestId('settings-features-save'));
            });

            await waitFor(() => expect(capturedBody).not.toBeNull());
            expect(capturedBody['terminal.enabled']).toBe(true);
            expect(capturedBody).not.toHaveProperty('notes.enabled');
            expect(capturedBody).not.toHaveProperty('features.panelSettings');
            expect(screen.queryByTestId('toggle-notes-enabled')).toBeNull();
            expect(screen.queryByTestId('toggle-panel-settings-enabled')).toBeNull();
        });

        it('renders Servers toggle unchecked by default and includes servers.enabled in PUT', async () => {
            let capturedBody: any = null;
            mockFetch.mockImplementation((url: string, options?: any) => {
                if (url.includes('/admin/config') && options?.method === 'PUT') {
                    capturedBody = JSON.parse(options.body);
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            resolved: {
                                terminal: { enabled: false }, notes: { enabled: false },
                                myWork: { enabled: false }, myLife: { enabled: false },
                                servers: { enabled: false },
                            },
                            sources: {},
                        }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });

            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('features');
            await waitFor(() => expect(screen.getByTestId('toggle-servers-enabled')).toBeDefined());

            const toggle = screen.getByTestId('toggle-servers-enabled') as HTMLInputElement;
            expect(toggle.checked).toBe(false);

            await act(async () => {
                fireEvent.click(toggle);
            });
            expect((screen.getByTestId('settings-features-save') as HTMLButtonElement).disabled).toBe(false);

            await act(async () => {
                fireEvent.click(screen.getByTestId('settings-features-save'));
            });
            await waitFor(() => expect(capturedBody).not.toBeNull());
            expect(capturedBody['servers.enabled']).toBe(true);
        });

        it('focusedDiff toggle saves features.focusedDiff', async () => {
            let capturedBody: Record<string, unknown> | null = null;
            mockFetch.mockImplementation((url: string, opts?: RequestInit) => {
                if (url.includes('/preferences')) {
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                if (opts?.method === 'PUT' && url.includes('/admin/config')) {
                    capturedBody = JSON.parse(opts.body as string);
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            resolved: {
                                terminal: { enabled: false }, notes: { enabled: false },
                                myWork: { enabled: false }, myLife: { enabled: false },
                                features: { focusedDiff: false },
                            },
                            sources: {},
                        }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });

            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('features');
            await waitFor(() => expect(screen.getByTestId('toggle-focused-diff-enabled')).toBeDefined());

            const toggle = screen.getByTestId('toggle-focused-diff-enabled') as HTMLInputElement;
            expect(toggle.checked).toBe(false);

            await act(async () => {
                fireEvent.click(toggle);
            });
            expect((screen.getByTestId('settings-features-save') as HTMLButtonElement).disabled).toBe(false);

            await act(async () => {
                fireEvent.click(screen.getByTestId('settings-features-save'));
            });
            await waitFor(() => expect(capturedBody).not.toBeNull());
            expect(capturedBody!['features.focusedDiff']).toBe(true);
        });

        it('Ralph multi-agent grilling toggle saves features.ralphMultiAgentGrill', async () => {
            let capturedBody: Record<string, unknown> | null = null;
            mockFetch.mockImplementation((url: string, opts?: RequestInit) => {
                if (url.includes('/preferences')) {
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                if (opts?.method === 'PUT' && url.includes('/admin/config')) {
                    capturedBody = JSON.parse(opts.body as string);
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            resolved: {
                                terminal: { enabled: false }, notes: { enabled: false },
                                myWork: { enabled: false }, myLife: { enabled: false },
                                features: { ralphMultiAgentGrill: false },
                            },
                            sources: {},
                        }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });

            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('ai');
            await waitFor(() => expect(screen.getByTestId('toggle-ralph-multi-agent-grill-enabled')).toBeDefined());

            const toggle = screen.getByTestId('toggle-ralph-multi-agent-grill-enabled') as HTMLInputElement;
            expect(toggle.checked).toBe(false);

            await act(async () => {
                fireEvent.click(toggle);
            });
            expect((screen.getByTestId('settings-tab-features-ai-save') as HTMLButtonElement).disabled).toBe(false);

            await act(async () => {
                fireEvent.click(screen.getByTestId('settings-tab-features-ai-save'));
            });
            await waitFor(() => expect(capturedBody).not.toBeNull());
            expect(capturedBody!['features.ralphMultiAgentGrill']).toBe(true);
        });

        it('cross-clone cherry-pick toggle saves features.gitCrossCloneCherryPick', async () => {
            let capturedBody: Record<string, unknown> | null = null;
            mockFetch.mockImplementation((url: string, opts?: RequestInit) => {
                if (url.includes('/preferences')) {
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                if (opts?.method === 'PUT' && url.includes('/admin/config')) {
                    capturedBody = JSON.parse(opts.body as string);
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            resolved: {
                                terminal: { enabled: false }, notes: { enabled: false },
                                myWork: { enabled: false }, myLife: { enabled: false },
                                features: { focusedDiff: false, gitCrossCloneCherryPick: false },
                            },
                            sources: {},
                        }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });

            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('features');
            await waitFor(() => expect(screen.getByTestId('toggle-git-cross-clone-cherry-pick-enabled')).toBeDefined());

            const toggle = screen.getByTestId('toggle-git-cross-clone-cherry-pick-enabled') as HTMLInputElement;
            expect(toggle.checked).toBe(false);

            await act(async () => {
                fireEvent.click(toggle);
            });
            expect((screen.getByTestId('settings-features-save') as HTMLButtonElement).disabled).toBe(false);

            await act(async () => {
                fireEvent.click(screen.getByTestId('settings-features-save'));
            });
            await waitFor(() => expect(capturedBody).not.toBeNull());
            expect(capturedBody!['features.gitCrossCloneCherryPick']).toBe(true);
        });

        it('commit chat lens toggle saves features.commitChatLens', async () => {
            let capturedBody: Record<string, unknown> | null = null;
            const configUpdates: Array<Record<string, unknown>> = [];
            (window as any).__DASHBOARD_CONFIG__ = { apiBasePath: '/api', wsPath: '/ws', commitChatLensEnabled: false };
            applyRuntimeConfigPatch({ commitChatLensEnabled: false });
            window.addEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, ((event: CustomEvent) => {
                configUpdates.push(event.detail.patch);
            }) as EventListener);
            mockFetch.mockImplementation((url: string, opts?: RequestInit) => {
                if (url.includes('/preferences')) {
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                if (opts?.method === 'PUT' && url.includes('/admin/config')) {
                    capturedBody = JSON.parse(opts.body as string);
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            resolved: {
                                terminal: { enabled: false }, notes: { enabled: false },
                                myWork: { enabled: false }, myLife: { enabled: false },
                                features: { commitChatLens: false },
                            },
                            sources: {},
                        }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });

            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('appearance');
            await waitFor(() => expect(screen.getByTestId('toggle-commit-chat-lens-enabled')).toBeDefined());

            const toggle = screen.getByTestId('toggle-commit-chat-lens-enabled') as HTMLInputElement;
            expect(toggle.checked).toBe(false);

            await act(async () => {
                fireEvent.click(toggle);
            });
            expect((screen.getByTestId('settings-tab-features-appearance-save') as HTMLButtonElement).disabled).toBe(false);

            await act(async () => {
                fireEvent.click(screen.getByTestId('settings-tab-features-appearance-save'));
            });
            await waitFor(() => expect(capturedBody).not.toBeNull());
            expect(capturedBody!['features.commitChatLens']).toBe(true);
            expect(configUpdates.some((patch) => patch.commitChatLensEnabled === true)).toBe(true);
            expect(isCommitChatLensEnabled()).toBe(true);
        });

        it('Advanced card shows read-only diagnostics without Save button', async () => {
            mockFullConfig();
            await act(async () => { renderWithProviders(); });
            await gotoSettingsSubTab('advanced');
            await waitFor(() => expect(screen.getByTestId('settings-advanced')).toBeDefined());

            const advancedCard = screen.getByTestId('settings-advanced');
            expect(advancedCard.querySelector('[data-testid="settings-advanced-save"]')).toBeNull();
            expect(screen.getByText(/Approve Permissions/)).toBeDefined();
        });
    });

    describe('AI Provider tab — claude toggle', () => {
        function mockConfigWithClaude(claudeEnabled: boolean, defaultProvider: string) {
            mockFetch.mockImplementation((url: string) => {
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            resolved: {
                                model: 'gpt-4', parallel: 1, timeout: null, output: 'table',
                                codex: { enabled: false },
                                claude: { enabled: claudeEnabled },
                                defaultProvider,
                            },
                            sources: { 'claude.enabled': 'default', defaultProvider: 'default' },
                        }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });
        }

        it('renders claude provider toggle in the AI Provider tab', async () => {
            mockConfigWithClaude(false, 'copilot');
            await act(async () => { renderWithProviders(); });

            // Navigate to AI Provider tab
            await act(async () => {
                fireEvent.click(screen.getByTestId('admin-tab-agents'));
            });

            await waitFor(() => expect(screen.getByTestId('toggle-claude-enabled')).toBeDefined());
            const toggle = screen.getByTestId('toggle-claude-enabled');
            expect(toggle.getAttribute('aria-checked')).toBe('false');
        });

        it('claude toggle reflects enabled=true from config', async () => {
            mockConfigWithClaude(true, 'claude');
            await act(async () => { renderWithProviders(); });

            await act(async () => {
                fireEvent.click(screen.getByTestId('admin-tab-agents'));
            });

            await waitFor(() => expect(screen.getByTestId('toggle-claude-enabled')).toBeDefined());
            const toggle = screen.getByTestId('toggle-claude-enabled');
            expect(toggle.getAttribute('aria-checked')).toBe('true');
        });

        it('default provider select includes "claude" option', async () => {
            mockConfigWithClaude(false, 'copilot');
            await act(async () => { renderWithProviders(); });

            await act(async () => {
                fireEvent.click(screen.getByTestId('admin-tab-agents'));
            });

            await waitFor(() => expect(screen.getByTestId('select-default-provider-copilot')).toBeDefined());
            expect(screen.getByTestId('select-default-provider-copilot')).toBeDefined();
            expect(screen.getByTestId('select-default-provider-codex')).toBeDefined();
            expect(screen.getByTestId('select-default-provider-claude')).toBeDefined();
        });

        it('saves claude.enabled when toggling and saving', async () => {
            let capturedBody: Record<string, any> | null = null;
            mockFetch.mockImplementation((url: string, options?: any) => {
                if (url.includes('/admin/config') && options?.method === 'PUT') {
                    capturedBody = JSON.parse(options.body);
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            resolved: { model: 'gpt-4', codex: { enabled: false }, claude: { enabled: false }, defaultProvider: 'copilot' },
                            sources: {},
                        }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });

            await act(async () => { renderWithProviders(); });

            await act(async () => {
                fireEvent.click(screen.getByTestId('admin-tab-agents'));
            });

            await waitFor(() => expect(screen.getByTestId('toggle-claude-enabled')).toBeDefined());

            // Toggle claude on
            await act(async () => {
                fireEvent.click(screen.getByTestId('toggle-claude-enabled'));
            });

            // Save button should now be enabled
            await waitFor(() => {
                const saveBtn = screen.getByTestId('settings-default-provider-save') as HTMLButtonElement;
                expect(saveBtn.disabled).toBe(false);
            });

            // Click Save
            await act(async () => {
                fireEvent.click(screen.getByTestId('settings-default-provider-save'));
            });

            await waitFor(() => expect(capturedBody).not.toBeNull());
            expect(capturedBody!['claude.enabled']).toBe(true);
        });
    });

    describe('AI Provider tab — quota cache loading', () => {
        it('loads cached quota when the AI Provider tab becomes active', async () => {
            const quotaCalls: string[] = [];
            mockFetch.mockImplementation((url: string) => {
                if (url.includes('/agent-providers/quota')) {
                    quotaCalls.push(url);
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            lastUpdated: '2026-06-06T12:00:00.000Z',
                            providers: [
                                {
                                    id: 'copilot',
                                    quotaTypes: [
                                        {
                                            type: 'chat',
                                            isUnlimitedEntitlement: false,
                                            usedRequests: 20,
                                            entitlementRequests: 100,
                                            remainingPercentage: 0.8,
                                            usageAllowedWithExhaustedQuota: false,
                                            overage: 0,
                                            resetDate: '2026-06-07T00:00:00.000Z',
                                        },
                                    ],
                                },
                            ],
                        }),
                    });
                }
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            resolved: {
                                model: 'gpt-4', parallel: 1, timeout: null, output: 'table',
                                codex: { enabled: false },
                                claude: { enabled: false },
                                defaultProvider: 'copilot',
                            },
                            sources: {},
                        }),
                    });
                }
                if (url.includes('/agent-providers') && !url.includes('quota')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            providers: [
                                { id: 'copilot', label: 'Copilot', enabled: true, available: true, locked: true },
                                { id: 'codex', label: 'Codex', enabled: false, available: false, installStatus: 'installed' },
                                { id: 'claude', label: 'Claude', enabled: false, available: false, installStatus: 'not-installed' },
                            ],
                        }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });

            await act(async () => { renderWithProviders(); });

            await act(async () => {
                fireEvent.click(screen.getByTestId('admin-tab-agents'));
            });

            await waitFor(() => expect(quotaCalls).toHaveLength(1));
            expect(quotaCalls[0]).toContain('/agent-providers/quota');
            expect(quotaCalls[0]).not.toContain('force=1');
            await waitFor(() => expect(screen.getAllByText('80% remaining').length).toBeGreaterThan(0));
            expect(screen.queryByText('Quota not loaded')).toBeNull();
        });
    });

    describe('AI Provider tab — SDK install buttons and badges', () => {
        function mockWithInstallStatuses(
            codexInstallStatus: string,
            claudeInstallStatus: string,
        ) {
            mockFetch.mockImplementation((url: string) => {
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            resolved: {
                                model: 'gpt-4', parallel: 1, timeout: null, output: 'table',
                                codex: { enabled: false },
                                claude: { enabled: false },
                                defaultProvider: 'copilot',
                            },
                            sources: {},
                        }),
                    });
                }
                // Agent providers list endpoint — returns installStatus per provider.
                if (url.includes('/agent-providers') && !url.includes('quota')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            providers: [
                                { id: 'copilot', label: 'Copilot', enabled: true, available: true, locked: true },
                                { id: 'codex', label: 'Codex', enabled: false, available: false, installStatus: codexInstallStatus },
                                { id: 'claude', label: 'Claude', enabled: false, available: false, installStatus: claudeInstallStatus },
                            ],
                        }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });
        }

        it('shows Install buttons when both providers are not-installed', async () => {
            mockWithInstallStatuses('not-installed', 'not-installed');
            await act(async () => { renderWithProviders(); });

            await act(async () => {
                fireEvent.click(screen.getByTestId('admin-tab-agents'));
            });

            await waitFor(() => {
                expect(screen.getByTestId('btn-install-codex')).toBeDefined();
                expect(screen.getByTestId('btn-install-claude')).toBeDefined();
            });
        });

        it('shows not-installed badge when codex status is not-installed', async () => {
            mockWithInstallStatuses('not-installed', 'not-installed');
            await act(async () => { renderWithProviders(); });

            await act(async () => {
                fireEvent.click(screen.getByTestId('admin-tab-agents'));
            });

            await waitFor(() => {
                expect(screen.getAllByTestId('sdk-install-badge-not-installed').length).toBeGreaterThan(0);
            });
        });

        it('shows installed badge and hides Install button when codex is installed', async () => {
            mockWithInstallStatuses('installed', 'not-installed');
            await act(async () => { renderWithProviders(); });

            await act(async () => {
                fireEvent.click(screen.getByTestId('admin-tab-agents'));
            });

            await waitFor(() => {
                expect(screen.queryByTestId('btn-install-codex')).toBeNull();
                expect(screen.getByTestId('sdk-install-badge-installed')).toBeDefined();
            });
        });

        it('shows install-failed badge and Install button when install failed', async () => {
            mockWithInstallStatuses('install-failed', 'not-installed');
            await act(async () => { renderWithProviders(); });

            await act(async () => {
                fireEvent.click(screen.getByTestId('admin-tab-agents'));
            });

            await waitFor(() => {
                expect(screen.getByTestId('btn-install-codex')).toBeDefined();
                expect(screen.getByTestId('sdk-install-badge-install-failed')).toBeDefined();
            });
        });

        it('clicking Install triggers POST to provider install endpoint', async () => {
            const postCalls: string[] = [];
            mockFetch.mockImplementation((url: string, options?: RequestInit) => {
                if (options?.method === 'POST' && url.includes('/providers/sdk/codex/install')) {
                    postCalls.push(url);
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({ status: 'installing', message: 'Installing…' }),
                    });
                }
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            resolved: { model: 'gpt-4', parallel: 1, timeout: null, output: 'table', codex: { enabled: false }, claude: { enabled: false }, defaultProvider: 'copilot' },
                            sources: {},
                        }),
                    });
                }
                if (url.includes('/agent-providers') && !url.includes('quota')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            providers: [
                                { id: 'copilot', label: 'Copilot', enabled: true, available: true, locked: true },
                                { id: 'codex', label: 'Codex', enabled: false, available: false, installStatus: 'not-installed' },
                                { id: 'claude', label: 'Claude', enabled: false, available: false, installStatus: 'not-installed' },
                            ],
                        }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
            });

            await act(async () => { renderWithProviders(); });

            await act(async () => {
                fireEvent.click(screen.getByTestId('admin-tab-agents'));
            });

            await waitFor(() => expect(screen.getByTestId('btn-install-codex')).toBeDefined());

            await act(async () => {
                fireEvent.click(screen.getByTestId('btn-install-codex'));
            });

            await waitFor(() => expect(postCalls.length).toBeGreaterThan(0));
            expect(postCalls[0]).toContain('/providers/sdk/codex/install');
        });
    });

    describe('auto provider routing controls', () => {
        it('saves the Auto provider routing feature flag from the AI Provider page', async () => {
            let capturedBody: any = null;
            mockFetch.mockImplementation((url: string, options?: any) => {
                if (url.includes('/admin/config') && options?.method === 'PUT') {
                    capturedBody = JSON.parse(options.body);
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            resolved: {
                                features: { autoAgentProviderRouting: false },
                            },
                            sources: {},
                        }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}), headers: new Headers() });
            });

            await act(async () => { renderWithProviders(); });
            await act(async () => {
                fireEvent.click(screen.getByTestId('admin-tab-agents'));
            });
            await waitFor(() => expect(screen.getByTestId('toggle-auto-agent-provider-routing-enabled')).toBeDefined());

            await act(async () => {
                fireEvent.click(screen.getByTestId('toggle-auto-agent-provider-routing-enabled'));
            });
            await act(async () => {
                fireEvent.click(screen.getByTestId('settings-default-provider-save'));
            });

            await waitFor(() => expect(capturedBody).not.toBeNull());
            expect(capturedBody['features.autoAgentProviderRouting']).toBe(true);
            expect(capturedBody.defaultProvider).toBe('copilot');
        });

        it('saves Auto enablement with the edited routing profile', async () => {
            let capturedBody: any = null;
            mockFetch.mockImplementation((url: string, options?: any) => {
                if (url.includes('/admin/config') && options?.method === 'PUT') {
                    capturedBody = JSON.parse(options.body);
                    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
                }
                if (url.includes('/admin/config')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            resolved: {
                                codex: { enabled: true },
                                claude: { enabled: true },
                                opencode: { enabled: false },
                                defaultProvider: 'copilot',
                                features: { autoAgentProviderRouting: true },
                                agentProviderRouting: {
                                    auto: {
                                        rules: [
                                            { provider: 'claude', enabled: true, minimumRemainingPercent: 33, weeklyGuard: { enabled: true, minimumRemainingPercent: 33 } },
                                            { provider: 'codex', enabled: true, minimumRemainingPercent: 33, weeklyGuard: { enabled: true, minimumRemainingPercent: 33 } },
                                            { provider: 'copilot', enabled: true, minimumRemainingPercent: 10, weeklyGuard: { enabled: true, minimumRemainingPercent: 10 } },
                                            { provider: 'opencode', enabled: true, minimumRemainingPercent: 25, weeklyGuard: { enabled: true, minimumRemainingPercent: 25 } },
                                        ],
                                        fallbackProvider: 'copilot',
                                    },
                                },
                            },
                            sources: {},
                        }),
                    });
                }
                if (url.includes('/admin/providers/availability')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({ codex: { available: true }, claude: { available: true }, opencode: { available: false, error: 'SDK not installed' } }),
                    });
                }
                if (url.includes('/agent-providers/quota')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            lastUpdated: '2026-06-06T17:00:00Z',
                            providers: [
                                { id: 'claude', quotaTypes: [{ type: 'five_hour', isUnlimitedEntitlement: false, usedRequests: 10, entitlementRequests: 100, remainingPercentage: 0.9, usageAllowedWithExhaustedQuota: false, overage: 0 }] },
                                { id: 'codex', quotaTypes: [{ type: 'five_hour', isUnlimitedEntitlement: false, usedRequests: 10, entitlementRequests: 100, remainingPercentage: 0.9, usageAllowedWithExhaustedQuota: false, overage: 0 }] },
                                { id: 'copilot', quotaTypes: [{ type: 'five_hour', isUnlimitedEntitlement: false, usedRequests: 10, entitlementRequests: 100, remainingPercentage: 0.9, usageAllowedWithExhaustedQuota: false, overage: 0 }] },
                                { id: 'opencode', quotaTypes: [{ type: 'five_hour', isUnlimitedEntitlement: false, usedRequests: 10, entitlementRequests: 100, remainingPercentage: 0.9, usageAllowedWithExhaustedQuota: false, overage: 0 }] },
                            ],
                        }),
                    });
                }
                if (url.includes('/agent-providers')) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve({
                            providers: [
                                { id: 'codex', installStatus: 'installed' },
                                { id: 'claude', installStatus: 'installed' },
                                { id: 'opencode', installStatus: 'not-installed' },
                            ],
                        }),
                    });
                }
                return Promise.resolve({ ok: true, json: () => Promise.resolve({}), headers: new Headers() });
            });

            await act(async () => { renderWithProviders(); });
            await act(async () => {
                fireEvent.click(screen.getByTestId('admin-tab-agents'));
            });
            await waitFor(() => expect(screen.getByTestId('toggle-auto-agent-provider-routing-enabled')).toBeDefined());

            await waitFor(() => expect(screen.getByTestId('auto-provider-threshold-claude')).toBeDefined());
            await act(async () => {
                fireEvent.change(screen.getByTestId('auto-provider-threshold-claude'), { target: { value: '35' } });
            });
            await act(async () => {
                fireEvent.click(screen.getByTestId('settings-default-provider-save'));
            });

            await waitFor(() => expect(capturedBody).not.toBeNull());
            expect(capturedBody.defaultProvider).toBe('copilot');
            expect(capturedBody['features.autoAgentProviderRouting']).toBe(true);
            expect(capturedBody['codex.enabled']).toBe(true);
            expect(capturedBody['claude.enabled']).toBe(true);
            expect(capturedBody['agentProviderRouting.auto']).toEqual(expect.objectContaining({
                fallbackProvider: 'copilot',
                rules: [
                    expect.objectContaining({ provider: 'claude', minimumRemainingPercent: 35 }),
                    expect.objectContaining({ provider: 'codex', minimumRemainingPercent: 33 }),
                    expect.objectContaining({ provider: 'copilot', minimumRemainingPercent: 10 }),
                    expect.objectContaining({ provider: 'opencode', minimumRemainingPercent: 25 }),
                ],
            }));
        });
    });
});

describe('AdminPanel — Server display-name shortcut', () => {
    let writes: Record<string, unknown>[];
    let storedName: string;
    let saveResponse: () => Promise<Response>;

    beforeEach(() => {
        writes = [];
        storedName = 'original';
        saveResponse = async () => Response.json({ resolved: { serve: { serverName: storedName }, model: 'original-model' } });
        mockFetch.mockImplementation(async (url: string, options?: RequestInit) => {
            if (url.includes('/admin/version')) return Response.json({ version: 'test', commit: 'test-commit' });
            if (url.includes('/admin/config') && options?.method === 'PUT') {
                const body = JSON.parse(String(options.body));
                writes.push(body);
                storedName = body['serve.serverName'] ?? '';
                return saveResponse();
            }
            if (url.includes('/admin/config')) {
                return Response.json({ resolved: { serve: { serverName: storedName }, model: 'original-model' } });
            }
            return Response.json({});
        });
    });

    async function openServer() {
        await act(async () => { renderWithProviders(); });
        await act(async () => { fireEvent.click(screen.getByTestId('admin-tab-server')); });
        return {
            input: document.getElementById('admin-server-name') as HTMLInputElement,
            button: document.getElementById('admin-server-name-save') as HTMLButtonElement,
        };
    }

    function shortcut(modifier: 'ctrlKey' | 'metaKey') {
        const event = new KeyboardEvent('keydown', { key: 's', [modifier]: true, bubbles: true, cancelable: true });
        window.dispatchEvent(event);
        return event;
    }

    it.each(['ctrlKey', 'metaKey'] as const)('%s saves only the visible server draft, suppressing browser Save even when clean', async (modifier) => {
        const { input, button } = await openServer();
        expect(input.value).toBe('original');
        expect(button.disabled).toBe(true);
        act(() => { expect(shortcut(modifier).defaultPrevented).toBe(true); });
        expect(writes).toEqual([]);
        act(() => { fireEvent.change(input, { target: { value: ' renamed ' } }); });
        expect(button.disabled).toBe(false);
        await act(async () => { expect(shortcut(modifier).defaultPrevented).toBe(true); });
        expect(writes).toEqual([{ 'serve.serverName': 'renamed' }]);
        expect(input.value).toBe('renamed');
        expect(button.disabled).toBe(true);
        act(() => { expect(shortcut(modifier).defaultPrevented).toBe(true); });
        expect(writes).toHaveLength(1);
        expect(mockFetch.mock.calls.some(([url]) => String(url).includes('/restart'))).toBe(false);
    });

    it('shares same-tick admission across repeated shortcuts, button and Enter through failure and retry', async () => {
        let release!: (response: Response) => void;
        saveResponse = () => new Promise<Response>(resolve => { release = resolve; });
        const { input, button } = await openServer();
        act(() => { fireEvent.change(input, { target: { value: ' draft ' } }); });
        act(() => {
            shortcut('ctrlKey');
            shortcut('metaKey');
            fireEvent.click(button);
            fireEvent.keyDown(input, { key: 'Enter' });
        });
        expect(writes).toHaveLength(1);
        expect(button.disabled).toBe(true);
        expect(input.value).toBe(' draft ');
        act(() => { shortcut('ctrlKey'); fireEvent.keyDown(input, { key: 'Enter' }); });
        expect(writes).toHaveLength(1);
        await act(async () => { release(Response.json({ error: 'Name rejected' }, { status: 500 })); });
        expect(await screen.findByText('Name rejected')).toBeDefined();
        expect(input.value).toBe(' draft ');
        expect(button.disabled).toBe(false);
        act(() => {
            fireEvent.keyDown(input, { key: 'Enter' });
            fireEvent.click(button);
            shortcut('ctrlKey');
        });
        expect(writes).toHaveLength(2);
        expect(button.disabled).toBe(true);
        await act(async () => { release(Response.json({ resolved: { serve: { serverName: 'draft' } } })); });
        expect(input.value).toBe('draft');
        expect(button.disabled).toBe(true);
        act(() => { fireEvent.keyDown(input, { key: 'Enter' }); shortcut('metaKey'); });
        expect(writes).toHaveLength(2);
    });

    it('button-led saves preserve edits on other pages and shortcuts never save a hidden server draft', async () => {
        const { input, button } = await openServer();
        act(() => { fireEvent.change(input, { target: { value: 'renamed' } }); });
        await act(async () => { fireEvent.click(screen.getByTestId('settings-nav-configure')); });
        await gotoSettingsSubTab('ai');
        act(() => { fireEvent.change(screen.getByDisplayValue('original-model'), { target: { value: 'model-draft' } }); });
        await act(async () => { fireEvent.click(screen.getByTestId('admin-tab-server')); });
        await act(async () => { fireEvent.click(document.getElementById('admin-server-name-save')!); });
        expect(writes).toEqual([{ 'serve.serverName': 'renamed' }]);
        await act(async () => { fireEvent.click(screen.getByTestId('settings-nav-configure')); });
        await gotoSettingsSubTab('ai');
        expect(screen.getByDisplayValue('model-draft')).toBeDefined();
        await act(async () => { fireEvent.click(screen.getByTestId('admin-tab-server')); });
        act(() => { fireEvent.change(document.getElementById('admin-server-name')!, { target: { value: 'hidden-draft' } }); });
        await act(async () => { fireEvent.click(screen.getByTestId('admin-tab-data')); });
        act(() => { expect(shortcut('ctrlKey').defaultPrevented).toBe(false); });
        expect(writes).toHaveLength(1);
        expect(button.isConnected).toBe(false);
        await act(async () => { fireEvent.click(screen.getByTestId('admin-tab-server')); });
        expect(screen.getByDisplayValue('hidden-draft')).toBeDefined();
    });
});

describe('AdminPanel — Browser page (desktop shell)', () => {
    function installDesktopShell() {
        const browser = {
            getPreferences: vi.fn(async () => ({ defaultEngine: 'electron', engines: [{ engine: 'electron', available: true }], clearing: [] })),
            onPreferencesChanged: vi.fn(() => () => { }),
            setDefaultEngine: vi.fn(), clearData: vi.fn(),
        };
        (window as { cocDesktop?: unknown }).cocDesktop = { isDesktop: true, browser };
    }

    beforeEach(() => {
        installDesktopShell();
        mockFetch.mockImplementation(() => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }));
    });
    afterEach(() => { delete (window as { cocDesktop?: unknown }).cocDesktop; });

    it('clicking the Browser row opens #admin/browser with the engine card', async () => {
        await act(async () => { renderWithProviders(); });
        await act(async () => { fireEvent.click(screen.getByTestId('admin-tab-browser')); });
        expect(window.location.hash).toBe('#admin/browser');
        await waitFor(() => expect(screen.getByTestId('desktop-browser-preferences')).toBeDefined());
        expect(await screen.findByLabelText('Default browser engine')).toBeDefined();
    });

    // Desktop engine/profile/history preferences stay installation-wide desktop
    // data: they save through the desktop bridge, never server config or
    // workspace preferences, beside the server-backed browser feature card.
    it('saves the default engine through the desktop bridge only, beside the server feature card', async () => {
        await act(async () => { renderWithProviders(); });
        await act(async () => { fireEvent.click(screen.getByTestId('admin-tab-browser')); });
        const selector = await screen.findByLabelText('Default browser engine');
        await waitFor(() => expect(screen.getByTestId('settings-tab-features-browser')).toBeDefined());
        expect(screen.getByTestId('browser-group-engine').contains(selector)).toBe(true);
        expect(screen.getByTestId('browser-group-profiles').textContent).toContain('Electron browser data');
        expect(screen.queryByTestId('desktop-browser-unavailable')).toBeNull();
        const bridge = (window as unknown as { cocDesktop: { browser: { setDefaultEngine: ReturnType<typeof vi.fn> } } }).cocDesktop.browser;
        bridge.setDefaultEngine.mockResolvedValue({ ok: true });
        mockFetch.mockClear();
        await act(async () => { fireEvent.change(selector, { target: { value: 'electron' } }); });
        await waitFor(() => expect(bridge.setDefaultEngine).toHaveBeenCalledWith('electron'));
        const writes = mockFetch.mock.calls.filter(([, options]) => options?.method && options.method !== 'GET');
        expect(writes).toEqual([]);
    });

    it('Appearance no longer renders the engine card', async () => {
        await act(async () => { renderWithProviders(); });
        await gotoSettingsSubTab('appearance');
        expect(screen.queryByTestId('desktop-browser-preferences')).toBeNull();
    });
});

describe('AdminPanel — Browser page (web dashboard)', () => {
    // Simulates a `#admin/browser` deep link: the router sets the admin sub-tab
    // before AdminPanel mounts.
    function OpenBrowserTab() {
        const { dispatch } = useApp();
        React.useLayoutEffect(() => { dispatch({ type: 'SET_ADMIN_SUB_TAB', tab: 'browser' }); }, [dispatch]);
        return null;
    }

    beforeEach(() => {
        delete (window as { cocDesktop?: unknown }).cocDesktop;
        mockFetch.mockImplementation(() => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }));
    });

    it('shows the Browser row outside the desktop shell', async () => {
        await act(async () => { renderWithProviders(); });
        await waitFor(() => expect(screen.getByTestId('settings-nav-configure')).toBeDefined());
        expect(screen.getAllByTestId('admin-tab-browser')).toHaveLength(1);
    });

    it('keeps a #admin/browser deep link on Browser with a desktop-only availability state', async () => {
        window.location.hash = '#admin/browser';
        await act(async () => {
            render(<AppProvider><OpenBrowserTab /><AdminPanel /></AppProvider>);
        });
        await waitFor(() => expect(screen.getByTestId('desktop-browser-unavailable')).toBeDefined());
        expect(window.location.hash).toBe('#admin/browser');
        expect(screen.queryByLabelText('Default browser engine')).toBeNull();
        expect(screen.getByTestId('browser-section-nav').textContent).toContain('Desktop data');
    });
});
