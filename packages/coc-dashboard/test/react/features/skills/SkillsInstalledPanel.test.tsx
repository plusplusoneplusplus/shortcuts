import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { SkillsInstalledPanel } from '../../../../src/react/features/skills/SkillsInstalledPanel';

const mockFetchApi = vi.hoisted(() => vi.fn());

// The global skill calls the panel makes (repo id '').
vi.mock('../../../../src/react/features/skills/skillExtensions', () => ({
    listGlobalSkills: async () => {
        const data = await mockFetchApi('/skills');
        return data?.skills ?? [];
    },
    getGlobalSkillSettings: () => mockFetchApi('/skills/config'),
    setGlobalSkillEnabled: (_client: unknown, name: string, enabled: boolean) => mockFetchApi('/skills/config', {
        method: 'PUT',
        body: JSON.stringify({ name, enabled }),
    }),
    getSkill: async (_client: unknown, _repoId: string, name: string) => (await mockFetchApi(`/skills/${encodeURIComponent(name)}`))?.skill ?? null,
    deleteSkill: (_client: unknown, _repoId: string, name: string) => mockFetchApi(`/skills/${encodeURIComponent(name)}`, { method: 'DELETE' }),
}));

afterEach(() => {
    vi.clearAllMocks();
});

const makeSkill = (name: string, overrides: Record<string, any> = {}) => ({
    name,
    description: `${name} description`,
    version: '1.0.0',
    ...overrides,
});

describe('SkillsInstalledPanel', () => {
    it('does not allow toggling before skill settings load', async () => {
        mockFetchApi
            .mockResolvedValueOnce({ skills: [makeSkill('bundled', { source: 'bundled' })] })
            .mockReturnValueOnce(new Promise(() => {}));
        render(<SkillsInstalledPanel />);
        expect((await screen.findByTestId('skills-installed-toggle-bundled') as HTMLInputElement).disabled).toBe(true);
    });

    it('can toggle bundled and extra skills without offering to delete them', async () => {
        mockFetchApi
            .mockResolvedValueOnce({ skills: [makeSkill('bundled', { source: 'bundled' }), makeSkill('extra', { source: 'global-extra-folder' })] })
            .mockResolvedValueOnce({ globalDisabledSkills: [] })
            .mockResolvedValueOnce({});
        render(<SkillsInstalledPanel />);
        await screen.findByTestId('skills-installed-item-bundled');
        expect(screen.queryByTestId('skills-installed-delete-btn-bundled')).toBeNull();
        expect(screen.queryByTestId('skills-installed-delete-btn-extra')).toBeNull();
        fireEvent.click(screen.getByTestId('skills-installed-toggle-bundled'));
        await waitFor(() => expect(mockFetchApi).toHaveBeenCalledWith('/skills/config',
            expect.objectContaining({ body: JSON.stringify({ name: 'bundled', enabled: false }) })));
    });

    it('reports a failed skill toggle', async () => {
        mockFetchApi
            .mockResolvedValueOnce({ skills: [makeSkill('bundled', { source: 'bundled' })] })
            .mockResolvedValueOnce({ globalDisabledSkills: [] })
            .mockRejectedValueOnce(new Error('Save failed'));
        render(<SkillsInstalledPanel />);
        fireEvent.click(await screen.findByTestId('skills-installed-toggle-bundled'));
        expect((await screen.findByRole('alert')).textContent).toContain('Save failed');
        expect((screen.getByTestId('skills-installed-toggle-bundled') as HTMLInputElement).checked).toBe(true);
    });
    it('shows loading state initially', () => {
        mockFetchApi.mockReturnValue(new Promise(() => {}));
        render(<SkillsInstalledPanel />);
        expect(screen.getByText('Loading global skills…')).toBeTruthy();
    });

    it('shows empty state when no skills installed', async () => {
        mockFetchApi
            .mockResolvedValueOnce({ skills: [] }) // /skills
            .mockResolvedValueOnce({ globalDisabledSkills: [] }); // /skills/config
        render(<SkillsInstalledPanel />);
        await waitFor(() => {
            expect(screen.getByTestId('skills-installed-empty')).toBeTruthy();
        });
    });

    it('renders each installed skill name', async () => {
        mockFetchApi
            .mockResolvedValueOnce({ skills: [makeSkill('my-skill'), makeSkill('other-skill')] })
            .mockResolvedValueOnce({ globalDisabledSkills: [] });
        render(<SkillsInstalledPanel />);
        await waitFor(() => {
            expect(screen.getByTestId('skills-installed-item-my-skill')).toBeTruthy();
            expect(screen.getByTestId('skills-installed-item-other-skill')).toBeTruthy();
        });
    });

    it('focuses the skill named by a deep link', async () => {
        window.location.hash = '#skills/installed/cloud-skill';
        mockFetchApi
            .mockResolvedValueOnce({ skills: [makeSkill('cloud-skill', { readError: 'EIO', folderPath: '/skills' })] })
            .mockResolvedValueOnce({ globalDisabledSkills: [] });
        render(<SkillsInstalledPanel />);
        const item = await screen.findByTestId('skills-installed-item-cloud-skill');
        await waitFor(() => expect(document.activeElement).toBe(item));
        window.location.hash = '';
    });

    it('shows skill description when present', async () => {
        mockFetchApi
            .mockResolvedValueOnce({ skills: [makeSkill('my-skill', { description: 'Does things' })] })
            .mockResolvedValueOnce({ globalDisabledSkills: [] });
        render(<SkillsInstalledPanel />);
        await waitFor(() => {
            expect(screen.getByText('Does things')).toBeTruthy();
        });
    });

    it('renders delete button for each skill', async () => {
        mockFetchApi
            .mockResolvedValueOnce({ skills: [makeSkill('alpha')] })
            .mockResolvedValueOnce({ globalDisabledSkills: [] });
        render(<SkillsInstalledPanel />);
        await waitFor(() => {
            expect(screen.getByTestId('skills-installed-delete-btn-alpha')).toBeTruthy();
        });
    });

    it('shows skill count text', async () => {
        mockFetchApi
            .mockResolvedValueOnce({ skills: [makeSkill('s1'), makeSkill('s2')] })
            .mockResolvedValueOnce({ globalDisabledSkills: [] });
        render(<SkillsInstalledPanel />);
        await waitFor(() => {
            expect(screen.getByText('2 global skill(s)')).toBeTruthy();
        });
    });

    it('calls DELETE fetch when delete is confirmed via two-step inline delete', async () => {
        mockFetchApi
            .mockResolvedValueOnce({ skills: [makeSkill('my-skill')] })
            .mockResolvedValueOnce({ globalDisabledSkills: [] })
            .mockResolvedValueOnce(undefined); // DELETE response
        render(<SkillsInstalledPanel />);
        await waitFor(() => {
            expect(screen.getByTestId('skills-installed-delete-btn-my-skill')).toBeTruthy();
        });
        // Step 1: click delete button to show confirm
        fireEvent.click(screen.getByTestId('skills-installed-delete-btn-my-skill'));
        await waitFor(() => {
            expect(screen.getByTestId('skills-installed-delete-confirm-my-skill')).toBeTruthy();
        });
        // Step 2: click Yes to confirm delete
        fireEvent.click(screen.getByTestId('skills-installed-delete-confirm-my-skill'));
        await waitFor(() => {
            expect(mockFetchApi).toHaveBeenCalledWith(
                expect.stringContaining('/skills/my-skill'),
                expect.objectContaining({ method: 'DELETE' })
            );
        });
    });

    it('does not call DELETE when delete is cancelled via No button', async () => {
        mockFetchApi
            .mockResolvedValueOnce({ skills: [makeSkill('my-skill')] })
            .mockResolvedValueOnce({ globalDisabledSkills: [] });
        render(<SkillsInstalledPanel />);
        await waitFor(() => {
            expect(screen.getByTestId('skills-installed-delete-btn-my-skill')).toBeTruthy();
        });
        // Step 1: click delete button to show confirm
        fireEvent.click(screen.getByTestId('skills-installed-delete-btn-my-skill'));
        await waitFor(() => {
            expect(screen.getByText('Delete?')).toBeTruthy();
        });
        // Step 2: click No to cancel
        fireEvent.click(screen.getByText('No'));
        // Should not have called DELETE — only initial loads (2 calls)
        expect(mockFetchApi).toHaveBeenCalledTimes(2);
        // Delete confirm prompt should be gone
        expect(screen.getByTestId('skills-installed-delete-btn-my-skill')).toBeTruthy();
    });

    it('renders refresh button', async () => {
        mockFetchApi
            .mockResolvedValueOnce({ skills: [makeSkill('s1')] })
            .mockResolvedValueOnce({ globalDisabledSkills: [] });
        render(<SkillsInstalledPanel />);
        await waitFor(() => {
            expect(screen.getByTestId('skills-installed-refresh-btn')).toBeTruthy();
        });
    });

    it('calls loadSkills and loadConfig when refresh button is clicked', async () => {
        mockFetchApi
            .mockResolvedValueOnce({ skills: [makeSkill('s1')] })
            .mockResolvedValueOnce({ globalDisabledSkills: [] })
            .mockResolvedValueOnce({ skills: [makeSkill('s1'), makeSkill('s2')] })
            .mockResolvedValueOnce({ globalDisabledSkills: [] });
        render(<SkillsInstalledPanel />);
        await waitFor(() => {
            expect(screen.getByTestId('skills-installed-refresh-btn')).toBeTruthy();
        });
        const callsBefore = mockFetchApi.mock.calls.length;
        fireEvent.click(screen.getByTestId('skills-installed-refresh-btn'));
        await waitFor(() => {
            expect(mockFetchApi.mock.calls.length).toBeGreaterThan(callsBefore);
        });
    });
});
