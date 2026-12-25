import { create, fromJsonString, toJson, toJsonString } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { ProjectConfigRepoSchema, ProjectConfigSchema, type ProjectConfig } from '../gen/coc/v1/project_config_pb';
import { ProjectConfigNoteKind, RepoSetupSchema, type Project, type ProjectService } from '../gen/coc/v1/project_pb';

type ConfigMethods = Pick<ServiceImpl<typeof ProjectService>, 'exportProject' | 'importProject'>;

function configOf(project: Project): ProjectConfig {
    const { name, icon, color, instructions, projectChatModel, threadModel, usageLimitAutoRetry, memberChatsInRepos, notifications } = project;
    return create(ProjectConfigSchema, {
        version: 1, name, icon, color, instructions, projectChatModel, threadModel, usageLimitAutoRetry, memberChatsInRepos, notifications,
        repos: project.repos.map(repo => ({
            url: repo.remoteUrl, name: repo.remoteUrl ? '' : repo.name, note: repo.description, readOnly: repo.readOnly,
            sandboxSetup: project.sandboxSetup[repo.id],
        })),
    });
}

/**
 * ProjectService's settings file, for the project's own settings and its repos.
 * An import checks the file and names its folders, but leaves the repos alone.
 */
export function createMockProjectConfig(find: (id: string) => Project, add: (name: string) => Project, changed: (project: Project) => Project): ConfigMethods {
    return {
        exportProject: req => {
            const project = find(req.projectId);
            return {
                fileName: `${project.name}.project.json`,
                json: `${toJsonString(ProjectConfigSchema, configOf(project), { prettySpaces: 2 })}\n`,
                notes: project.repos.filter(repo => !repo.remoteUrl).map(repo => ({ kind: ProjectConfigNoteKind.FOLDER, name: repo.name })),
            };
        },
        importProject: req => {
            let config: ProjectConfig;
            try {
                config = fromJsonString(ProjectConfigSchema, req.json);
            } catch (err) {
                throw new ConnectError(err instanceof Error ? err.message : String(err), Code.InvalidArgument);
            }
            if (config.version !== 1) {throw new ConnectError('this is not a project settings file: it has no version', Code.InvalidArgument);}
            if (!config.name.trim()) {throw new ConnectError('name: Project name must not be empty', Code.InvalidArgument);}
            const current = req.projectId ? find(req.projectId) : undefined;
            const settings = (of: ProjectConfig) => toJson(ProjectConfigSchema, of) as Record<string, unknown>;
            const before = current ? settings(configOf(current)) : {};
            const after = settings(config);
            const text = (value: unknown) => value === undefined ? '' : JSON.stringify(value);
            const changes = [...new Set([...Object.keys(before), ...Object.keys(after)])]
                .filter(key => !['$schema', 'version', 'repos'].includes(key) && text(before[key]) !== text(after[key]))
                .map(setting => ({ setting, item: '', before: text(before[setting]), after: text(after[setting]) }));
            const repos = config.repos.filter(repo => repo.url || req.folders[repo.name]);
            const project = req.validateOnly ? undefined : current ?? add(config.name);
            if (project) {
                const { name, icon, color, instructions, projectChatModel, threadModel, usageLimitAutoRetry, memberChatsInRepos, notifications } = config;
                Object.assign(project, { name, icon, color, instructions, projectChatModel, threadModel, usageLimitAutoRetry, memberChatsInRepos, notifications });
            }
            return {
                project: project && changed(project),
                changes: [...changes, ...repos.map(repo => ({ setting: 'repos', item: repo.url || repo.name, before: '', after: toJsonString(ProjectConfigRepoSchema, repo) }))],
                notes: config.repos.filter(repo => !repos.includes(repo)).map(repo => ({ kind: ProjectConfigNoteKind.FOLDER, name: repo.name })),
                setupCommands: [
                    ...repos.filter(repo => repo.sandboxSetup).map(repo => create(RepoSetupSchema, {
                        repoUrl: repo.url || repo.name, command: repo.sandboxSetup!.command, copy: repo.sandboxSetup!.copy,
                    })),
                    ...config.environment?.repos ?? [],
                ],
            };
        },
    };
}
