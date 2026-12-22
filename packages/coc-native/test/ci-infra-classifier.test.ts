/**
 * Unit tests for the CI infrastructure-failure classifier: every signature in
 * the known signatures (`CI_INFRA_REASONS`), the before-checkout rule, and real failures that
 * must stay unclassified (a wrong "infra" verdict re-runs CI instead of
 * fixing the PR).
 */

import { describe, it, expect } from 'vitest';
import {
    CI_INFRA_REASONS,
    classifyCiInfraFailure,
    failedBeforeCheckout,
    matchInfraSignature,
} from '../src/triggers';

describe('matchInfraSignature', () => {
    it.each([
        ['registry limit', 'Error response from daemon: toomanyrequests: Data limit exceeded'],
        ['registry limit', 'ghcr.io: Data limit exceeded'],
        ['registry limit', 'You have reached your pull rate limit. You may increase the limit by authenticating'],
        ['container pull', '##[error]Docker pull failed with exit code 1'],
        ['container pull', 'Error response from daemon: Get "https://ghcr.io/v2/": net/http: request canceled'],
        ['runner lost', '##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped'],
        ['runner lost', 'The self-hosted runner: r1 lost communication with the server.'],
        ['runner lost', 'The hosted runner encountered an error while running your job. (Error Type: Disconnect).'],
        ['runner lost', 'The job was not acquired by Runner of type hosted even after multiple attempts'],
        ['network timeout', 'npm error code ECONNRESET'],
        ['network timeout', 'npm ERR! code ETIMEDOUT'],
        ['network timeout', 'npm error network request to https://registry.npmjs.org/x failed'],
        ['network timeout', 'warning: spurious network error (2 tries remaining): [28] Timeout was reached'],
        ['network timeout', 'error: failed to download from `https://static.crates.io/crates/serde/1.0.0/download`'],
        ['network timeout', 'curl: (28) Operation timed out after 300000 milliseconds'],
        ['network timeout', '##[error]Unable to resolve action `actions/setup-node@v4`, unable to find version'],
        ['network timeout', 'Error: connect ETIMEDOUT 140.82.112.3:443 https://github.com/owner/tool/releases/download/v1/tool.tgz'],
        ['network timeout', 'request to https://nodejs.org/dist/v24.0.0/node.tar.gz failed, reason: socket hang up'],
    ])('reports %s for %j', (reason, text) => {
        expect(matchInfraSignature(text)).toBe(reason);
    });

    it.each([
        'FAIL test/server/foo.test.ts > handles ECONNRESET from the mock server',
        'error[E0308]: mismatched types',
        '##[error]Process completed with exit code 1.',
        'Error: rate limit exceeded in GitHub API test fixture',
        '',
    ])('leaves %j unclassified', text => {
        expect(matchInfraSignature(text)).toBeUndefined();
    });

    it('keeps the signature list small and explicit', () => {
        expect(CI_INFRA_REASONS).toEqual(['registry limit', 'container pull', 'runner lost', 'network timeout']);
        const samples = ['toomanyrequests', 'Docker pull failed with exit code 1', 'The runner has received a shutdown signal', 'curl: (28) timeout'];
        expect(samples.map(matchInfraSignature)).toEqual([...CI_INFRA_REASONS]);
    });
});

describe('failedBeforeCheckout', () => {
    it('counts a failure in the runner setup steps', () => {
        expect(failedBeforeCheckout([{ name: 'Set up job', conclusion: 'failure' }])).toBe(true);
        expect(failedBeforeCheckout([
            { name: 'Set up job', conclusion: 'success' },
            { name: 'Initialize containers', conclusion: 'failure' },
        ])).toBe(true);
    });

    it('counts an action step that failed before the checkout step', () => {
        expect(failedBeforeCheckout([
            { name: 'Set up job', conclusion: 'success' },
            { name: 'Run step-security/harden-runner@v2', conclusion: 'failure' },
            { name: 'Run actions/checkout@v4', conclusion: 'skipped' },
        ])).toBe(true);
    });

    it('does not count a script step before checkout, a failure after checkout, or a job without failed steps', () => {
        expect(failedBeforeCheckout([
            { name: 'Check PR title', conclusion: 'failure' },
            { name: 'Run actions/checkout@v4', conclusion: 'skipped' },
        ])).toBe(false);
        expect(failedBeforeCheckout([
            { name: 'Run actions/checkout@v4', conclusion: 'success' },
            { name: 'Run actions/setup-node@v4', conclusion: 'failure' },
        ])).toBe(false);
        expect(failedBeforeCheckout([{ name: 'Set up job', conclusion: 'success' }])).toBe(false);
        expect(failedBeforeCheckout(undefined)).toBe(false);
    });
});

describe('classifyCiInfraFailure', () => {
    it('prefers a log signature, then annotations, then the before-checkout rule', () => {
        expect(classifyCiInfraFailure({
            steps: [{ name: 'Initialize containers', conclusion: 'failure' }],
            log: 'toomanyrequests: Data limit exceeded',
        })).toBe('registry limit');
        expect(classifyCiInfraFailure({ annotations: ['The runner has received a shutdown signal.'] })).toBe('runner lost');
        expect(classifyCiInfraFailure({ steps: [{ name: 'Set up job', conclusion: 'failure' }] })).toBe('job setup');
    });

    it('treats a test failure, or a job with no evidence, as real', () => {
        expect(classifyCiInfraFailure({
            steps: [{ name: 'Run actions/checkout@v4', conclusion: 'success' }, { name: 'Test', conclusion: 'failure' }],
            log: 'FAIL a.test.ts\n##[error]Process completed with exit code 1.',
        })).toBeUndefined();
        expect(classifyCiInfraFailure({})).toBeUndefined();
    });
});
