/**
 * Classifies a failed CI job as a CI *infrastructure* failure (the job never
 * got to test the PR's code) or not. Pure and deliberately conservative: a
 * job is infra only when its failure matches one of a small, explicit list of
 * signatures, or it failed in the runner's own setup before checkout.
 * Anything else (including "no log available") is treated as a real failure,
 * because a wrong "infra" verdict makes CoC re-run CI instead of waking the
 * thread to fix it.
 */

/** One step of a GitHub Actions job, as the jobs API reports it. */
export interface CiJobStep {
    name?: string;
    conclusion?: string | null;
    number?: number;
}

/** What the classifier looks at for one failed job. */
export interface CiJobFailureEvidence {
    steps?: readonly CiJobStep[];
    /** The failing part of the job log (timestamps stripped is fine). */
    log?: string;
    /** Check-run annotation messages (e.g. "The runner has received a shutdown signal"). */
    annotations?: readonly string[];
}

/** A known infrastructure signature and the short reason shown to people. */
export interface CiInfraSignature {
    reason: string;
    pattern: RegExp;
}

const DOWNLOAD_HOSTS = String.raw`(?:registry\.npmjs\.org|static\.crates\.io|index\.crates\.io|crates\.io|objects\.githubusercontent\.com|github\.com\/\S+\/releases|nodejs\.org\/dist)`;
const NET_ERRORS = String.raw`(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|socket hang up)`;

/**
 * The known infrastructure failures, most specific first. Keep this list
 * short and explicit; every entry has a test in `ci-infra-classifier.test.ts`.
 */
export const CI_INFRA_SIGNATURES: readonly CiInfraSignature[] = [
    // Container registry quota / rate limit (e.g. ghcr/Docker Hub "toomanyrequests").
    { reason: 'registry limit', pattern: /toomanyrequests|Data limit exceeded|pull rate limit/i },
    // The job's container image could not be pulled.
    { reason: 'container pull', pattern: /Docker pull failed with exit code|Error response from daemon: (?:Get|Head) "?https?:\/\/\S+\/v2\//i },
    // The runner died, was never assigned, or lost its connection.
    {
        reason: 'runner lost',
        pattern: /The runner has received a shutdown signal|lost communication with the server|The hosted runner encountered an error|was not acquired by Runner/i,
    },
    // Downloading actions, toolchains or packages timed out or was reset.
    {
        reason: 'network timeout',
        pattern: new RegExp([
            String.raw`npm (?:ERR!|error) (?:code ${NET_ERRORS}|network)`,
            String.raw`spurious network error`,
            String.raw`failed to download from \`?https?:`,
            String.raw`curl: \((?:6|7|28|35|52|56)\)`,
            String.raw`Unable to resolve action|Failed to resolve action download info`,
            String.raw`${NET_ERRORS}[^\n]*${DOWNLOAD_HOSTS}`,
            String.raw`${DOWNLOAD_HOSTS}[^\n]*${NET_ERRORS}`,
        ].join('|'), 'i'),
    },
];

/** Steps the runner itself runs before any workflow step. */
const RUNNER_SETUP_STEPS = new Set(['set up job', 'initialize containers', 'set up runner']);

/** `uses:` steps are named `Run owner/repo@ref` (or `Run owner/repo/path@ref`). */
const ACTION_STEP = /^Run [\w.-]+\/[\w./-]+@\S+$/;
const CHECKOUT_STEP = /checkout/i;

/** The reason of the first signature found in `text`, if any. */
export function matchInfraSignature(text: string | undefined): string | undefined {
    if (!text) return undefined;
    return CI_INFRA_SIGNATURES.find(signature => signature.pattern.test(text))?.reason;
}

/**
 * True when the job's first failed step ran before its code was checked out
 * and was not a workflow script: the runner's own setup ("Set up job",
 * "Initialize containers"), or an action step (`Run owner/repo@ref`) placed
 * before the checkout step.
 */
export function failedBeforeCheckout(steps: readonly CiJobStep[] | undefined): boolean {
    if (!steps?.length) return false;
    const failedIndex = steps.findIndex(step => step.conclusion === 'failure');
    if (failedIndex < 0) return false;
    const failed = (steps[failedIndex].name ?? '').trim();
    if (RUNNER_SETUP_STEPS.has(failed.toLowerCase())) return true;
    const checkoutIndex = steps.findIndex(step => CHECKOUT_STEP.test(step.name ?? ''));
    return checkoutIndex > failedIndex && ACTION_STEP.test(failed);
}

/**
 * The short infrastructure reason for a failed job (`registry limit`,
 * `container pull`, `runner lost`, `network timeout`, `job setup`), or
 * `undefined` when it looks like a real failure.
 */
export function classifyCiInfraFailure(evidence: CiJobFailureEvidence): string | undefined {
    const signature = matchInfraSignature(evidence.log) ?? matchInfraSignature(evidence.annotations?.join('\n'));
    if (signature) return signature;
    return failedBeforeCheckout(evidence.steps) ? 'job setup' : undefined;
}
