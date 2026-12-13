import { clone, create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { SkillSchema, SkillService, SkillSource, type Skill } from '../gen/coc/v1/skill_pb';

/** Skills keyed by repo id; '' holds the global ones, which every repo also sees. */
export function defaultMockSkills(): Record<string, Skill[]> {
    const skill = (name: string, description: string, source: SkillSource, sourceLabel: string, body: string) =>
        create(SkillSchema, { name, description, source, sourceLabel, enabled: true, body, references: source === SkillSource.REPO ? ['references/api.md'] : [] });
    return {
        '': [
            skill('draft', 'Draft a UX spec for a feature.', SkillSource.GLOBAL, 'global', '# Draft\n\nWrite the spec first.'),
            skill('terse-replies', 'Ultra-compressed replies.', SkillSource.BUNDLED, 'bundled', '# Terse\n\nBe brief.'),
        ],
        'repo-shortcuts': [
            skill('impl', 'Implement a change with tests.', SkillSource.REPO, 'repo', '# impl\n\nAdd tests for every change.'),
        ],
    };
}

/** The mock skill service, plus `visible(repoId)`: the skills a chat in that repo sees, with their on/off state. */
export function createMockSkillService(skills: Record<string, Skill[]>): ServiceImpl<typeof SkillService> & { visible(repoId: string): Skill[] } {
    const off = new Map<string, Set<string>>();
    const disabled = (repoId: string) => new Set([...(off.get('') ?? []), ...(repoId ? off.get(repoId) ?? [] : [])]);
    const all = (repoId: string) => {
        if (repoId && !skills[repoId]) {throw new ConnectError(`repo ${repoId} not found`, Code.NotFound);}
        return repoId ? [...skills[repoId], ...skills['']] : skills[''];
    };
    const view = (repoId: string, s: Skill, detail: boolean) => {
        const out = clone(SkillSchema, s);
        out.enabled = !disabled(repoId).has(s.name);
        if (!detail) {out.body = '';}
        return out;
    };
    const find = (repoId: string, name: string) => {
        const found = all(repoId).find(s => s.name === name);
        if (!found) {throw new ConnectError(`skill ${name} not found`, Code.NotFound);}
        return found;
    };
    return {
        visible: (repoId: string) => all(repoId).map(s => view(repoId, s, false)),
        listSkills: (req) => ({ skills: all(req.repoId).map(s => view(req.repoId, s, false)) }),
        getSkill: (req) => ({ skill: view(req.repoId, find(req.repoId, req.name), true) }),
        deleteSkill: (req) => {
            const own = skills[req.repoId] ?? [];
            const at = own.findIndex(s => s.name === req.name);
            if (at < 0) {throw new ConnectError(`skill ${req.name} is not installed here`, Code.NotFound);}
            own.splice(at, 1);
            return {};
        },
        setSkillEnabled: (req) => {
            find(req.repoId, req.name);
            const set = off.get(req.repoId) ?? new Set<string>();
            if (req.enabled) {set.delete(req.name);} else {set.add(req.name);}
            off.set(req.repoId, set);
            return {};
        },
    };
}
