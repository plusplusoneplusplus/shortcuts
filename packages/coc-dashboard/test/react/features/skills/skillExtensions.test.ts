import { describe, it, expect, vi } from 'vitest';
vi.unmock('../../../../src/react/api/rpc');
import type { CocClient } from '../../../../src/react/api/coc-client';
import { installSkills, listGlobalSkills, listSkills, readSkillFile, scanSkills, setGlobalSkillEnabled, setGlobalSkillSettings, setSkillSettings } from '../../../../src/react/features/skills/skillExtensions';

const connectResponse = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

const bodyOf = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => {
    const body = fetchMock.mock.calls[call][1]?.body;
    return JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array));
};
const urlOf = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => String(fetchMock.mock.calls[call][0]);

const clientAt = (baseUrl: string, fetchMock: ReturnType<typeof vi.fn>) =>
    ({ options: { baseUrl, apiBasePath: '/api', fetch: fetchMock } }) as unknown as CocClient;

const skill = (name: string, extra: Record<string, unknown> = {}) => ({
    id: `skill:${name}`, kind: 'EXTENSION_KIND_SKILL', name, installed: true, enabled: true, origin: 'SKILL_ORIGIN_REPO', source: 'repo', path: '/r/.github/skills', ...extra,
});

describe('skills over ExtensionService', () => {
    it('keeps global skill read errors and the source path', async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({
            extensions: [skill('offline', {
                origin: 'SKILL_ORIGIN_GLOBAL_EXTRA_FOLDER', source: 'global-extra-folder',
                path: '/extra', skillReadError: 'EIO',
            })],
        }));
        const skills = await listGlobalSkills(clientAt('', fetchMock));
        expect(bodyOf(fetchMock)).toEqual({ kinds: ['EXTENSION_KIND_SKILL'], globalSkillSources: true });
        expect(skills).toEqual([expect.objectContaining({ name: 'offline', folderPath: '/extra', readError: 'EIO' })]);
    });

    it("lists a repo's installed skills as SkillInfo on the client's own server", async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({
            extensions: [skill('impl', { description: 'Implement', references: ['api.md'] }), skill('gone', { installed: false, globalSetting: 'EXTENSION_SETTING_OFF' })],
        }));
        const list = await listSkills(clientAt('https://remote.test', fetchMock), 'ws-1');
        expect(urlOf(fetchMock)).toBe('https://remote.test/rpc/coc.v1.ExtensionService/ListExtensions');
        expect(bodyOf(fetchMock)).toEqual({ kinds: ['EXTENSION_KIND_SKILL'], repoId: 'ws-1' });
        expect(list).toEqual([{ name: 'impl', description: 'Implement', references: ['api.md'], scripts: [], source: 'repo', folderPath: '/r/.github/skills', folderLabel: 'repo' }]);
    });

    it('turns skills off by diffing the requested list, including names that are not installed', async () => {
        const fetchMock = vi.fn()
            .mockImplementationOnce(async () => connectResponse({ extensions: [skill('impl', { repoSetting: 'EXTENSION_SETTING_OFF' }), skill('draft')] }))
            .mockImplementation(async () => connectResponse({}));
        await setSkillSettings(clientAt('', fetchMock), 'ws-1', { disabledSkills: ['draft', 'missing'] });
        expect(fetchMock.mock.calls.slice(1).map((_c, i) => bodyOf(fetchMock, i + 1))).toEqual([
            { extension: { id: 'skill:impl' }, updateMask: 'repoSetting', repoId: 'ws-1' },
            { extension: { id: 'skill:draft', repoSetting: 'EXTENSION_SETTING_OFF' }, updateMask: 'repoSetting', repoId: 'ws-1' },
            { extension: { id: 'skill:missing', repoSetting: 'EXTENSION_SETTING_OFF' }, updateMask: 'repoSetting', repoId: 'ws-1' },
        ]);
    });

    it('updates auto-detection without changing disabled skills', async () => {
        const fetchMock = vi.fn().mockImplementation(async (url: string) => connectResponse(
            url.endsWith('/ListExtensions') ? { extensions: [skill('impl', { globalSetting: 'EXTENSION_SETTING_OFF' })] } : {},
        ));
        await setGlobalSkillSettings(clientAt('', fetchMock), { autoDetectDefaultFolders: false });
        const updates = fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/UpdateExtension'));
        expect(updates).toHaveLength(1);
        expect(bodyOf(fetchMock)).toEqual({
            extension: { autoDetect: 'EXTENSION_SETTING_OFF' }, updateMask: 'autoDetect',
        });
    });

    it('updates only the selected global skill', async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({}));
        await setGlobalSkillEnabled(clientAt('', fetchMock), 'impl', false);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(bodyOf(fetchMock)).toEqual({
            extension: { id: 'skill:impl', globalSetting: 'EXTENSION_SETTING_OFF' }, updateMask: 'globalSetting',
        });
    });

    it('scans a source as a dry-run install and reports failures as success: false', async () => {
        const fetchMock = vi.fn()
            .mockImplementationOnce(async () => connectResponse({ extensions: [skill('found', { installed: false, path: 'skills/found' })] }))
            .mockImplementationOnce(async () => new Response(JSON.stringify({ code: 'invalid_argument', message: 'bad source' }), { status: 400, headers: { 'content-type': 'application/json' } }));
        const client = clientAt('', fetchMock);
        await expect(scanSkills(client, 'ws-1', 'owner/repo')).resolves.toEqual({ success: true, skills: [{ name: 'found', path: 'skills/found', alreadyExists: false }] });
        expect(bodyOf(fetchMock)).toEqual({ kind: 'EXTENSION_KIND_SKILL', source: 'owner/repo', repoId: 'ws-1', dryRun: true });
        await expect(scanSkills(client, 'ws-1', 'nope')).resolves.toMatchObject({ success: false, error: 'bad source', skills: [] });
    });

    it('installs the scanned skills by name and totals the results', async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({
            results: [{ name: 'a', action: 'INSTALL_ACTION_INSTALLED' }, { name: 'b', action: 'INSTALL_ACTION_SKIPPED', reason: 'exists' }],
        }));
        const res = await installSkills(clientAt('', fetchMock), 'ws-1', { url: 'owner/repo', skillsToInstall: [{ name: 'a', path: 'a' }, { name: 'b', path: 'b' }] });
        expect(bodyOf(fetchMock)).toEqual({ kind: 'EXTENSION_KIND_SKILL', source: 'owner/repo', repoId: 'ws-1', names: ['a', 'b'] });
        expect(res).toEqual({
            installed: 1, skipped: 1, failed: 0,
            details: [{ name: 'a', success: true, action: 'installed' }, { name: 'b', success: false, action: 'skipped', reason: 'exists' }],
        });
    });

    it('reads a skill file through GetExtension', async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({ extension: skill('impl'), fileContent: '# API', fileSize: '5' }));
        await expect(readSkillFile(clientAt('', fetchMock), 'ws-1', 'impl', 'references/api.md')).resolves.toEqual({ path: 'references/api.md', content: '# API', size: 5 });
        expect(bodyOf(fetchMock)).toEqual({ id: 'skill:impl', repoId: 'ws-1', filePath: 'references/api.md' });
    });
});
