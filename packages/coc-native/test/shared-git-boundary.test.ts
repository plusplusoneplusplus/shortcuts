import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import * as browserOrigin from '@plusplusoneplusplus/coc-shared/git/origin-id';
import * as browserRepo from '@plusplusoneplusplus/coc-shared/git/repo-identity';
import { normalizeRemoteUrl as browserNormalize } from '@plusplusoneplusplus/coc-shared/git/normalize-url';
import * as native from '../src/shared-git';
import { renderSharedGitTypes } from '../scripts/shared-git-types.mjs';

const remotes = [
    '', ' ', '\uFEFF https://github.com/Owner/Repo.git/ \uFEFF', '\u0085https://host/repo\u0085',
    'git@github.com:Owner/Repo.git', 'https://user:pass@github.com/owner/repo.git/',
    'ssh://git@github.com/owner/repo', 'git://github.com/owner/repo.git/',
    'https://dev.azure.com/org/project/_git/repo', 'git@ssh.dev.azure.com:v3/org/project/repo',
    'https://org.visualstudio.com/DefaultCollection/project/_git/repo',
    'https://ORG.VISUALSTUDIO.COM/project/_git/repo', 'https://gitlab.com/group/project.git',
    'ssh://git@host:2222/deep/nested/repo.git', 'https://host/repo///', 'HTTPS://host/Repo.GIT/',
    'https://github.com/a_b/c', 'https://github.com/a/b_c',
    'https://github.com/owner/caf%C3%A9', 'https://github.com/owner/caf\u00E9',
    'https://github.com/owner/%E9', 'https://github.com/owner/%ED%A0%80',
    'https://github.com/owner/re%zzpo', 'https://github.com/owner/%2520',
    'https://github.com/owner/%2Fother', 'https://github.com/owner/%00',
    'https://host/repo.git\n', 'git@host:team\nrepo', 'https://host/\u{1F600}',
];

describe('shared Git Rust boundary', () => {
    it('matches browser URL normalization and protocol-sensitive hashes', () => {
        expect(native.nativeSharedGitStatus().loaded).toBe(true);
        for (const remote of remotes) {
            expect(native.normalizeRemoteUrl(remote), remote).toBe(browserNormalize(remote));
            const normalized = browserOrigin.normalizeRemoteUrlForHash(remote);
            expect(native.normalizeRemoteUrlForHash(remote), remote).toBe(normalized);
            expect(native.computeRemoteHash(remote), remote)
                .toBe(createHash('sha256').update(normalized).digest('hex').slice(0, 16));
        }
    });

    it('matches origin IDs and the exact null/omitted metadata shape across workspaces', () => {
        for (const remoteUrl of [...remotes, null, undefined]) {
            for (const workspaceId of ['ws-1', 'ws_2', null, undefined]) {
                const input = { remoteUrl, workspaceId };
                if (!remoteUrl?.trim() && !workspaceId) {
                    expect(() => native.resolveCanonicalOrigin(input)).toThrow(/workspaceId is required/);
                    continue;
                }
                const expected = browserOrigin.resolveCanonicalOrigin(input);
                expect(native.resolveCanonicalOrigin(input), JSON.stringify(input)).toStrictEqual(expected);
                expect(native.resolveCanonicalOriginId(input)).toBe(expected.originId);
            }
        }
    });

    it('matches clone identity and known-origin priority over name fallbacks', () => {
        const inputs = [
            ...remotes.map(remoteUrl => ({ remoteUrl, name: 'Fallback', rootPath: '/work/root' })),
            {}, { name: 'Repo.git' }, { name: '', rootPath: 'C:\\work\\Repo.git\\' },
            { name: '  \uFEFFRepo.GIT\uFEFF  ' }, null, undefined,
        ];
        const identities = inputs.map(input => {
            const expected = browserRepo.resolveRepoIdentity(input);
            expect(native.resolveRepoIdentity(input), JSON.stringify(input)).toStrictEqual(expected);
            return expected;
        });
        for (const source of identities) {
            for (const target of identities) {
                expect(native.isSameRepoClone(source, target)).toBe(browserRepo.isSameRepoClone(source, target));
                expect(native.isSameNormalizedOrigin(source.normalizedOrigin, target.normalizedOrigin))
                    .toBe(browserRepo.isSameNormalizedOrigin(source.normalizedOrigin, target.normalizedOrigin));
            }
        }
        expect(native.isSameNormalizedOrigin(undefined, null)).toBe(false);
    });

    it('commits browser declarations generated from Rust without runtime dependencies', () => {
        const bindings = fs.readFileSync(path.join(__dirname, '../src/native-bindings.ts'), 'utf8');
        const generated = fs.readFileSync(
            path.join(__dirname, '../../coc-shared/src/git/generated-types.ts'), 'utf8');
        expect(generated).toBe(renderSharedGitTypes(bindings));
        expect(generated).not.toMatch(/\bimport\b/);
        expect(() => renderSharedGitTypes('')).toThrow(/omitted shared Git type/);
    });
});
