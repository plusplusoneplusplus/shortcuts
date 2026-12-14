/**
 * Generate `src/ado/contracts.ts` from `azure-devops-node-api` (a dev
 * dependency): the runtime enums the ADO code compares against, and the
 * contract metadata (`TypeInfo`) the SDK deserializes responses with: date
 * fields become `Date`s, enum names become numbers.
 *
 * Only the response types CoC reads, and what they reach, are emitted.
 * `test/ado/contracts.test.ts` fails when the committed file drifts from the
 * installed SDK. Run: `node scripts/generate-ado-contracts.mjs`.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CONTRACTS_FILE = path.join(packageRoot, 'src', 'ado', 'contracts.ts');

const MODULES = {
    Git: 'azure-devops-node-api/interfaces/GitInterfaces',
    WorkItemTracking: 'azure-devops-node-api/interfaces/WorkItemTrackingInterfaces',
    Core: 'azure-devops-node-api/interfaces/CoreInterfaces',
    VSS: 'azure-devops-node-api/interfaces/common/VSSInterfaces',
};

/** Response contracts the facade deserializes, by SDK module. */
const ROOTS = {
    Git: [
        'GitPullRequest', 'GitPullRequestCommentThread', 'GitPullRequestIteration',
        'GitPullRequestIterationChanges', 'GitRef', 'GitCommitRef', 'GitPullRequestStatus', 'GitStatus', 'GitRepository',
    ],
    WorkItemTracking: ['WorkItemQueryResult', 'CommentList', 'Comment'],
};

/** Enums the ADO code uses as values, re-exported with the SDK's types. */
const RUNTIME_ENUMS = [
    'GitPullRequestMergeStrategy', 'GitStatusState', 'GitVersionType', 'PullRequestAsyncStatus',
    'PullRequestStatus', 'VersionControlChangeType',
];

const FIELD_KEYS = [
    'isArray', 'isDate', 'isDictionary', 'dictionaryKeyIsDate', 'dictionaryValueIsDate',
    'enumType', 'typeInfo', 'dictionaryKeyEnumType', 'dictionaryValueEnumType', 'dictionaryValueTypeInfo',
];

export function renderAdoContracts() {
    const modules = Object.fromEntries(Object.entries(MODULES).map(([name, id]) => [name, require(id)]));
    const names = new Map();
    for (const [moduleName, mod] of Object.entries(modules)) {
        for (const [name, info] of Object.entries(mod.TypeInfo)) {
            if (!names.has(info)) names.set(info, `${moduleName}_${name}`);
        }
    }
    const nameOf = info => {
        const name = names.get(info);
        if (!name) throw new Error('contract metadata outside the known SDK modules');
        return name;
    };

    const types = [];
    const enums = [];
    const visit = info => {
        if (info.enumValues) {
            if (!enums.includes(info)) enums.push(info);
            return;
        }
        if (types.includes(info)) return;
        types.push(info);
        for (const field of Object.values(info.fields ?? {})) {
            for (const key of ['enumType', 'typeInfo', 'dictionaryKeyEnumType', 'dictionaryValueEnumType', 'dictionaryValueTypeInfo']) {
                if (field[key]) visit(field[key]);
            }
            if (field.dictionaryValueFieldInfo) throw new Error('dictionaryValueFieldInfo is not supported');
        }
    };
    for (const [moduleName, roots] of Object.entries(ROOTS)) {
        for (const root of roots) visit(modules[moduleName].TypeInfo[root]);
    }

    const out = [];
    out.push(
        '/* eslint-disable */',
        '/**',
        ' * Generated from `azure-devops-node-api` by `scripts/generate-ado-contracts.mjs`. Do not edit.',
        ' *',
        ' * The SDK enums the ADO code uses as values (typed as the SDK\'s enums), and the',
        ' * contract metadata the SDK deserializes responses with. Parity:',
        ' * `test/ado/contracts.test.ts`.',
        ' */',
        '',
        "import type * as Git from 'azure-devops-node-api/interfaces/GitInterfaces';",
        "import type { ContractEnum, ContractType } from './contract-serializer';",
        '',
    );
    for (const name of RUNTIME_ENUMS) {
        const value = modules.Git[name];
        if (!value) throw new Error(`unknown Git enum ${name}`);
        out.push(`export const ${name} = ${JSON.stringify(value)} as unknown as typeof Git.${name};`);
        out.push(`export type ${name} = Git.${name};`);
    }
    out.push('');
    for (const info of enums) {
        out.push(`const ${nameOf(info)}: ContractEnum = { enumValues: ${JSON.stringify(info.enumValues)} };`);
    }
    out.push('');
    for (const info of types) out.push(`const ${nameOf(info)}: ContractType = { fields: {} };`);
    out.push('');
    for (const info of types) {
        const fields = Object.entries(info.fields ?? {}).map(([fieldName, field]) => {
            const parts = FIELD_KEYS.filter(key => field[key] !== undefined).map(key => {
                const value = field[key];
                return `${key}: ${typeof value === 'object' ? nameOf(value) : JSON.stringify(value)}`;
            });
            return `    ${JSON.stringify(fieldName)}: { ${parts.join(', ')} },`;
        });
        out.push(`${nameOf(info)}.fields = {`, ...fields, '};');
    }
    out.push('', '/** Response contracts, by SDK interface name. */', 'export const TypeInfo = {');
    for (const [moduleName, roots] of Object.entries(ROOTS)) {
        for (const root of roots) {
            const key = moduleName === 'Git' ? root : `WorkItemTracking${root}`;
            out.push(`    ${key}: ${nameOf(modules[moduleName].TypeInfo[root])},`);
        }
    }
    out.push('};', '');
    return out.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    fs.writeFileSync(CONTRACTS_FILE, renderAdoContracts());
}
