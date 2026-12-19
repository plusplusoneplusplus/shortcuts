export {
    SandboxManager,
    SandboxError,
    matchesCopyPattern,
    holdsWork,
    parseRepoLimits,
    repoKey,
    clonePath,
    readMachineLoad,
    type MachineLoad,
    type SandboxManagerOptions,
    type AcquireOptions,
    type SandboxWorktreeWork,
    type SandboxRecordStore,
    type SandboxActivity,
    type SandboxCopySource,
    type SandboxGitRunner,
    type SandboxSetupRunner,
    type GitCredentialSource,
} from './manager';
export { parseSandboxRepoUrl, type ParsedRepoUrl } from './repo-url';
export { resolveSandboxLocation } from './location';
export { slugifyBranchComponent, buildWorktreeBranch, baseRefError } from './refs';
