import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import { SkillSchema, SkillService, SkillSource, type Skill } from '@plusplusoneplusplus/coc-api';
import { loopbackJson } from './loopback';

export interface SkillServiceDeps {
    /** This server's own REST base URL; every call goes through its skill routes. */
    getLocalBaseUrl: () => string;
}

interface SkillJson {
    name: string; description?: string; source?: string; folderLabel?: string;
    promptBody?: string; references?: string[]; scripts?: string[];
}

const SOURCE: Record<string, SkillSource> = {
    'global': SkillSource.GLOBAL, 'global-extra-folder': SkillSource.EXTRA_FOLDER, 'repo': SkillSource.REPO, 'bundled': SkillSource.BUNDLED,
    'linked-repo': SkillSource.OTHER_REPO, 'repo-group-member': SkillSource.OTHER_REPO, 'extra-folder': SkillSource.EXTRA_FOLDER,
};

export function toSkill(s: SkillJson, enabled: boolean, detail = false): Skill {
    const source = SOURCE[s.source ?? 'global'] ?? SkillSource.UNSPECIFIED;
    return create(SkillSchema, {
        name: s.name, description: s.description ?? '', source, sourceLabel: s.folderLabel ?? s.source ?? 'global', enabled,
        body: detail ? s.promptBody ?? '' : '', references: s.references ?? [], scripts: s.scripts ?? [],
    });
}

const name = (value: string) => {
    if (!value || value.includes('/') || value.includes('\\') || value === '.' || value === '..') {
        throw new ConnectError('a skill name is required', Code.InvalidArgument);
    }
    return encodeURIComponent(value);
};

const repoPath = (repoId: string) => `/api/workspaces/${encodeURIComponent(repoId)}`;
const skillsPath = (repoId: string) => repoId ? `${repoPath(repoId)}/skills` : '/api/skills';

/** Skill names turned off for the repo and everywhere. */
async function disabledSkills(baseUrl: string, repoId: string): Promise<Set<string>> {
    const global = await loopbackJson<{ globalDisabledSkills?: string[] }>(baseUrl, '/api/skills/config');
    const own = repoId ? await loopbackJson<{ disabledSkills?: string[] }>(baseUrl, `${repoPath(repoId)}/skills-config`) : {};
    return new Set([...(global.globalDisabledSkills ?? []), ...(own.disabledSkills ?? [])]);
}

/** The skills a repo's chats see (global ones for an empty repo id), with their on/off state. */
export async function listSkillsFor(baseUrl: string, repoId: string): Promise<Skill[]> {
    const [{ skills }, off] = await Promise.all([loopbackJson<{ skills: SkillJson[] }>(baseUrl, skillsPath(repoId)), disabledSkills(baseUrl, repoId)]);
    return skills.map(s => toSkill(s, !off.has(s.name)));
}

export function createSkillService(deps: SkillServiceDeps): ServiceImpl<typeof SkillService> {
    const call = <T>(pathname: string, method = 'GET', body?: unknown) => loopbackJson<T>(deps.getLocalBaseUrl(), pathname, method, body);
    const repo = repoPath;
    const disabled = (repoId: string) => disabledSkills(deps.getLocalBaseUrl(), repoId);

    return {
        async listSkills(req) {
            return { skills: await listSkillsFor(deps.getLocalBaseUrl(), req.repoId) };
        },

        async getSkill(req) {
            const [{ skill }, off] = await Promise.all([call<{ skill: SkillJson }>(`${skillsPath(req.repoId)}/${name(req.name)}`), disabled(req.repoId)]);
            return { skill: toSkill(skill, !off.has(skill.name), true) };
        },

        async deleteSkill(req) {
            await call(`${skillsPath(req.repoId)}/${name(req.name)}`, 'DELETE');
            return {};
        },

        async setSkillEnabled(req) {
            name(req.name);
            const toggle = (list: string[] | undefined) => {
                const rest = (list ?? []).filter(n => n !== req.name);
                return req.enabled ? rest : [...rest, req.name];
            };
            if (req.repoId) {
                const current = await call<{ disabledSkills?: string[] }>(`${repo(req.repoId)}/skills-config`);
                await call(`${repo(req.repoId)}/skills-config`, 'PUT', { disabledSkills: toggle(current.disabledSkills) });
            } else {
                const current = await call<{ globalDisabledSkills?: string[] }>('/api/skills/config');
                await call('/api/skills/config', 'PUT', { globalDisabledSkills: toggle(current.globalDisabledSkills) });
            }
            return {};
        },
    };
}

export function registerSkillService(router: ConnectRouter, deps: SkillServiceDeps): void {
    router.service(SkillService, createSkillService(deps));
}
