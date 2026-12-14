import * as fs from 'fs';
import * as Git from 'azure-devops-node-api/interfaces/GitInterfaces';
import { describe, expect, it } from 'vitest';

// @ts-expect-error -- plain .mjs generator without type declarations
import { CONTRACTS_FILE, renderAdoContracts } from '../../scripts/generate-ado-contracts.mjs';
import * as contracts from '../../src/ado/contracts';

describe('generated ADO contracts', () => {
    it('match the installed azure-devops-node-api', () => {
        // A Windows checkout may turn the generated file's line endings into CRLF.
        expect(fs.readFileSync(CONTRACTS_FILE, 'utf8').replace(/\r\n/g, '\n')).toBe(renderAdoContracts());
    });

    it('re-export the SDK enums with the same values', () => {
        for (const name of ['GitPullRequestMergeStrategy', 'GitStatusState', 'GitVersionType', 'PullRequestAsyncStatus', 'PullRequestStatus', 'VersionControlChangeType'] as const) {
            expect(contracts[name]).toEqual(Git[name]);
        }
    });
});
