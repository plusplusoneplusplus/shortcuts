import { clone, create, type MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import {
    ExtensionKind, ExtensionSchema, ExtensionSetting, InstallAction, InstallResultSchema, SkillFolderStatus, SkillOrigin,
    InstallExtensionResponseSchema, type Extension, type GetExtensionRequest, type InstallExtensionRequest, type ListExtensionsRequest,
    type UpdateExtensionRequest,
} from '../gen/coc/v1/extension_pb';

/** Skills and skill folders keyed by repo id; '' holds the global ones, which every repo also sees. */
export interface MockSkills {
    skills: Record<string, Extension[]>;
    folders: Record<string, Extension[]>;
    /** Bundled skills that can be installed. */
    bundled: Extension[];
    autoDetect: boolean;
}

const skill = (init: MessageInitShape<typeof ExtensionSchema> & { name: string }) => create(ExtensionSchema, {
    id: `skill:${init.name}`, kind: ExtensionKind.SKILL, installed: true, supported: true, enabled: true, ...init,
});

const folder = (init: MessageInitShape<typeof ExtensionSchema> & { path: string }) => create(ExtensionSchema, {
    id: `skill-folder:${init.path}`, kind: ExtensionKind.SKILL_FOLDER, name: init.path.split('/').pop() ?? init.path,
    installed: true, supported: true, folderStatus: SkillFolderStatus.AVAILABLE, ...init,
});

export function defaultMockSkills(): MockSkills {
    return {
        skills: {
            '': [
                skill({ name: 'draft', description: 'Draft a UX spec for a feature.', origin: SkillOrigin.GLOBAL, source: 'global', path: '~/.coc/skills', body: '# Draft\n\nWrite the spec first.' }),
                skill({ name: 'terse-replies', description: 'Ultra-compressed replies.', origin: SkillOrigin.GLOBAL, source: 'global', path: '~/.coc/skills', body: '# Terse\n\nBe brief.' }),
            ],
            'repo-shortcuts': [
                skill({
                    name: 'impl', description: 'Implement a change with tests.', origin: SkillOrigin.REPO, source: 'repo', path: '.github/skills',
                    body: '# impl\n\nAdd tests for every change.', references: ['references/api.md'],
                }),
            ],
        },
        folders: {
            '': [folder({ path: '~/.coc/skills', origin: SkillOrigin.GLOBAL, global: true, skillCount: 2 })],
            'repo-shortcuts': [folder({ path: '.github/skills', origin: SkillOrigin.REPO, skillCount: 1 })],
        },
        bundled: [
            skill({ name: 'code-review', description: 'Review a diff against your repo rules.', origin: SkillOrigin.BUNDLED, source: 'bundled', installed: false }),
            skill({ name: 'terse-replies', description: 'Ultra-compressed replies.', origin: SkillOrigin.BUNDLED, source: 'bundled', installed: false }),
        ],
        autoDetect: true,
    };
}

export const isSkillKind = (kind: ExtensionKind) => kind === ExtensionKind.SKILL || kind === ExtensionKind.SKILL_FOLDER;
export const isSkillId = (id: string) => id.startsWith('skill:') || id.startsWith('skill-folder:');

const files: Record<string, string> = { 'references/api.md': '# API\n\nThe mock API reference.' };

/** The mock skills, with the real server's rules: off for a repo when off there or globally. */
export function createMockSkills(data: MockSkills) {
    const off = new Map<string, Set<string>>();
    const disabled = (repoId: string) => new Set([...(off.get('') ?? []), ...(repoId ? off.get(repoId) ?? [] : [])]);
    const known = (repoId: string) => {
        if (repoId && !data.skills[repoId]) {throw new ConnectError(`repo ${repoId} not found`, Code.NotFound);}
    };
    const all = (repoId: string) => {
        known(repoId);
        return repoId ? [...data.skills[repoId], ...data.skills['']] : data.skills[''];
    };
    const view = (repoId: string, s: Extension, detail: boolean) => {
        const out = clone(ExtensionSchema, s);
        out.enabled = !disabled(repoId).has(s.name);
        out.globalSetting = off.get('')?.has(s.name) ? ExtensionSetting.OFF : ExtensionSetting.UNSPECIFIED;
        out.repoSetting = repoId && off.get(repoId)?.has(s.name) ? ExtensionSetting.OFF : ExtensionSetting.UNSPECIFIED;
        if (!detail) {out.body = '';}
        return out;
    };
    const find = (repoId: string, name: string) => {
        const found = all(repoId).find(s => s.name === name);
        if (!found) {throw new ConnectError(`skill ${name} not found`, Code.NotFound);}
        return found;
    };
    const key = (id: string, prefix: string) => {
        if (!id.startsWith(prefix) || id.length === prefix.length) {throw new ConnectError(`not a ${prefix.slice(0, -1)} id: ${id}`, Code.InvalidArgument);}
        return id.slice(prefix.length);
    };
    const setOff = (scope: string, name: string, value: ExtensionSetting) => {
        const set = off.get(scope) ?? new Set<string>();
        if (value === ExtensionSetting.OFF) {set.add(name);} else {set.delete(name);}
        off.set(scope, set);
    };

    return {
        /** The skills a chat in that repo sees, with their on/off state. */
        visible: (repoId: string) => all(repoId).map(s => view(repoId, s, false)),

        list(req: ListExtensionsRequest): Extension[] {
            const out: Extension[] = [];
            if (req.kinds.includes(ExtensionKind.SKILL)) {
                const own = req.repoId ? all(req.repoId) : data.skills[''];
                out.push(...own.map(s => view(req.repoId, s, false)));
                if (req.available) {
                    const have = new Set(own.map(s => s.name));
                    out.push(...data.bundled.filter(b => !have.has(b.name)).map(b => clone(ExtensionSchema, b)));
                }
            }
            if (req.kinds.includes(ExtensionKind.SKILL_FOLDER)) {
                known(req.repoId);
                out.push(...[...(req.repoId ? data.folders[req.repoId] ?? [] : []), ...data.folders['']].map(f => clone(ExtensionSchema, f)));
            }
            return out;
        },

        get(req: GetExtensionRequest) {
            if (req.id.startsWith('skill-folder:')) {
                const path = key(req.id, 'skill-folder:');
                const found = [...(data.folders[req.repoId] ?? []), ...data.folders['']].find(f => f.path === path);
                if (!found) {throw new ConnectError(`skill folder ${path} not found`, Code.NotFound);}
                return { extension: clone(ExtensionSchema, found), fileContent: '', fileSize: 0n };
            }
            const s = find(req.repoId, key(req.id, 'skill:'));
            if (!req.filePath) {return { extension: view(req.repoId, s, true), fileContent: '', fileSize: 0n };}
            const content = s.references.includes(req.filePath) || s.scripts.includes(req.filePath) ? files[req.filePath] ?? '' : undefined;
            if (content === undefined) {throw new ConnectError(`file ${req.filePath} not found`, Code.NotFound);}
            return { extension: view(req.repoId, s, true), fileContent: content, fileSize: BigInt(content.length) };
        },

        install(req: InstallExtensionRequest): MessageInitShape<typeof InstallExtensionResponseSchema> {
            const source = req.source.trim();
            if (!source) {throw new ConnectError('source is required', Code.InvalidArgument);}
            known(req.repoId);
            if (req.kind === ExtensionKind.SKILL_FOLDER) {
                const list = data.folders[req.repoId] ??= [];
                const existing = list.find(f => f.configured === source);
                if (existing) {return { extension: clone(ExtensionSchema, existing) };}
                const added = folder({
                    path: source, configured: source, source, global: !req.repoId,
                    origin: req.repoId ? SkillOrigin.EXTRA_FOLDER : SkillOrigin.GLOBAL_EXTRA_FOLDER, folderStatus: SkillFolderStatus.MISSING,
                });
                list.push(added);
                return { extension: clone(ExtensionSchema, added) };
            }
            if (source !== 'bundled') {throw new ConnectError(`the mock server only installs bundled skills, not ${source}`, Code.InvalidArgument);}
            const own = data.skills[req.repoId];
            const picked = data.bundled.filter(b => !req.names.length || req.names.includes(b.name));
            const found = picked.map(b => {
                const out = clone(ExtensionSchema, b);
                out.installed = own.some(s => s.name === b.name);
                return out;
            });
            if (req.dryRun) {return { extensions: found };}
            const results = found.map(f => {
                if (f.installed && !req.replace) {return create(InstallResultSchema, { name: f.name, action: InstallAction.SKIPPED, reason: 'already installed' });}
                const at = own.findIndex(s => s.name === f.name);
                const installed = skill({
                    name: f.name, description: f.description, origin: req.repoId ? SkillOrigin.REPO : SkillOrigin.GLOBAL,
                    source: req.repoId ? 'repo' : 'global', path: req.repoId ? '.github/skills' : '~/.coc/skills', body: `# ${f.name}`,
                });
                if (at >= 0) {own[at] = installed;} else {own.push(installed);}
                return create(InstallResultSchema, { name: f.name, action: at >= 0 ? InstallAction.REPLACED : InstallAction.INSTALLED });
            });
            return { extensions: own.filter(s => results.some(r => r.name === s.name && r.action !== InstallAction.SKIPPED)).map(s => view(req.repoId, s, false)), results };
        },

        update(req: UpdateExtensionRequest) {
            const paths = req.updateMask?.paths ?? [];
            const x = req.extension!;
            if (!x.id) {
                if (x.autoDetect === ExtensionSetting.UNSPECIFIED) {throw new ConnectError('auto_detect must be ON or OFF', Code.InvalidArgument);}
                data.autoDetect = x.autoDetect === ExtensionSetting.ON;
                return {};
            }
            const name = key(x.id, 'skill:');
            known(req.repoId);
            for (const path of paths) {
                if (path === 'global_setting') {setOff('', name, x.globalSetting);} else if (path === 'repo_setting') {
                    if (!req.repoId) {throw new ConnectError('repo_id is required for repo_setting', Code.InvalidArgument);}
                    setOff(req.repoId, name, x.repoSetting);
                } else {throw new ConnectError(`cannot update ${path} of a skill`, Code.InvalidArgument);}
            }
            const found = all(req.repoId).find(s => s.name === name);
            return { extension: view(req.repoId, found ?? skill({ name, installed: false }), false) };
        },

        delete(id: string, repoId: string) {
            known(repoId);
            if (id.startsWith('skill-folder:')) {
                const path = key(id, 'skill-folder:');
                const list = data.folders[repoId] ?? [];
                const at = list.findIndex(f => f.configured && (f.configured === path || f.path === path));
                if (at < 0) {throw new ConnectError(`${path} is not a configured skill folder here`, Code.NotFound);}
                list.splice(at, 1);
                return {};
            }
            const name = key(id, 'skill:');
            const own = data.skills[repoId] ?? [];
            const at = own.findIndex(s => s.name === name);
            if (at < 0) {throw new ConnectError(`skill ${name} is not installed here`, Code.NotFound);}
            own.splice(at, 1);
            return {};
        },

        get autoDetect() { return data.autoDetect; },
    };
}

export type MockSkillExtensions = ReturnType<typeof createMockSkills>;
