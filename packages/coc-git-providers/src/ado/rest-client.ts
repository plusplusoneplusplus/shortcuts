import { Readable } from 'stream';
import { NativeAdoRestClient } from '@plusplusoneplusplus/coc-native';
import type { IGitApi } from 'azure-devops-node-api/GitApi';
import type { IWorkItemTrackingApi } from 'azure-devops-node-api/WorkItemTrackingApi';
import type { IBuildApi } from 'azure-devops-node-api/BuildApi';
import type { IPolicyApi } from 'azure-devops-node-api/PolicyApi';
import { formatResponse, type ContractType } from './contract-serializer';
import { TypeInfo } from './contracts';

/** `GitApi`, `WorkItemTrackingApi`, `BuildApi` and `PolicyApi` `RESOURCE_AREA_ID`s. */
const GIT_AREA_ID = '4e080c62-fa21-4fbc-8fef-2a10a2b38049';
const WIT_AREA_ID = '5264459e-e5e0-4bd8-b118-0985e68a4ec5';
const BUILD_AREA_ID = '965220d5-5bb9-42cf-8d67-9b146df2a5a4';
const POLICY_AREA_ID = 'fb13a388-40dd-4a04-b530-013a739c72ef';

/** The slice of `IGitApi` CoC calls, with the SDK's signatures and results. */
export type AdoGitApi = Pick<IGitApi,
    | 'getRepository' | 'getPullRequests' | 'getPullRequestById' | 'createPullRequest' | 'updatePullRequest'
    | 'createThread' | 'getThreads' | 'updateThread' | 'createComment'
    | 'createPullRequestReviewers' | 'createPullRequestReviewer' | 'getPullRequestReviewers'
    | 'getPullRequestIterations' | 'getPullRequestIterationChanges' | 'getRefs' | 'getPullRequestCommits'
    | 'getPullRequestStatuses' | 'getStatuses' | 'getItemText' | 'getItemContent'>;

/** The slice of `IWorkItemTrackingApi` CoC calls. */
export type AdoWorkItemTrackingApi = Pick<IWorkItemTrackingApi,
    'getWorkItem' | 'getWorkItems' | 'createWorkItem' | 'updateWorkItem' | 'queryByWiql' | 'getComments' | 'addComment'>;

/** The slice of `IBuildApi` CoC calls (failed check logs). */
export type AdoBuildApi = Pick<IBuildApi, 'getBuildTimeline' | 'getBuildLogLines'>;

/** The slice of `IPolicyApi` CoC calls (a PR's branch policy evaluations, e.g. build validation). */
export type AdoPolicyApi = Pick<IPolicyApi, 'getPolicyEvaluations'>;

/**
 * The slice of the SDK's `WebApi` CoC uses. Production uses
 * {@link createAdoConnection} (the Rust client in `coc-native`); tests pass a
 * stub, or a real `WebApi`, with the same shape.
 */
export interface AdoConnection {
    getGitApi(): Promise<AdoGitApi>;
    getWorkItemTrackingApi(): Promise<AdoWorkItemTrackingApi>;
    /** Optional so older stubs keep compiling; check logs need it. */
    getBuildApi?(): Promise<AdoBuildApi>;
    /** Optional like `getBuildApi`; build-validation policy checks need it. */
    getPolicyApi?(): Promise<AdoPolicyApi>;
}

type Params = Record<string, unknown>;

/**
 * An `IGitApi`/`IWorkItemTrackingApi` method on the native client: route and
 * query parameters by name, the SDK's response contract and collection flag.
 */
function json<T>(client: NativeAdoRestClient, method: string, type: ContractType | null, isCollection: boolean) {
    return async (params: Params, body?: unknown): Promise<T> => {
        const { result } = await client.request(method, params, body);
        return formatResponse<T>(result, type, isCollection);
    };
}

/** An ADO read that answered with an error status; `statusCode` says which. */
export class AdoHttpError extends Error {
    constructor(readonly statusCode: number, method: string, detail: string) {
        super(`${method} failed with HTTP ${statusCode}${detail ? `: ${detail}` : ''}`);
        this.name = 'AdoHttpError';
    }
}

async function stream(client: NativeAdoRestClient, method: string, params: Params): Promise<NodeJS.ReadableStream> {
    const { statusCode, body } = await client.requestRaw(method, params);
    // An error body (401, 404, 429...) is not file content.
    if (statusCode < 200 || statusCode >= 300) {
        throw new AdoHttpError(statusCode, method, body.toString('utf8', 0, Math.min(body.byteLength, 300)).trim());
    }
    return Readable.from(body.byteLength ? [body] : []);
}

function itemParams(
    repositoryId: string, path: string, project: string | undefined, rest: unknown[],
): Params {
    if (path == null) throw new TypeError('path can not be null or undefined');
    const [scopePath, recursionLevel, includeContentMetadata, latestProcessedChange, download,
        versionDescriptor, includeContent, resolveLfs, sanitize] = rest;
    return {
        project, repositoryId, path, scopePath, recursionLevel, includeContentMetadata, latestProcessedChange,
        download, versionDescriptor, includeContent, resolveLfs, sanitize,
    };
}

function gitApi(client: NativeAdoRestClient): AdoGitApi {
    const call = <T>(method: string, type: ContractType | null, isCollection: boolean) =>
        json<T>(client, `git.${method}`, type, isCollection);
    const getRepository = call<any>('getRepository', TypeInfo.GitRepository, false);
    const getPullRequests = call<any>('getPullRequests', TypeInfo.GitPullRequest, true);
    const getPullRequestById = call<any>('getPullRequestById', TypeInfo.GitPullRequest, false);
    const createPullRequest = call<any>('createPullRequest', TypeInfo.GitPullRequest, false);
    const updatePullRequest = call<any>('updatePullRequest', TypeInfo.GitPullRequest, false);
    const createThread = call<any>('createThread', TypeInfo.GitPullRequestCommentThread, false);
    const getThreads = call<any>('getThreads', TypeInfo.GitPullRequestCommentThread, true);
    const updateThread = call<any>('updateThread', TypeInfo.GitPullRequestCommentThread, false);
    // `TypeInfo.Comment` only revives dates; callers parse them.
    const createComment = call<any>('createComment', null, false);
    const createPullRequestReviewer = call<any>('createPullRequestReviewer', null, false);
    const createPullRequestReviewers = call<any>('createPullRequestReviewers', null, true);
    const getPullRequestReviewers = call<any>('getPullRequestReviewers', null, true);
    const getPullRequestIterations = call<any>('getPullRequestIterations', TypeInfo.GitPullRequestIteration, true);
    const getPullRequestIterationChanges = call<any>('getPullRequestIterationChanges', TypeInfo.GitPullRequestIterationChanges, false);
    const getRefs = call<any>('getRefs', TypeInfo.GitRef, true);
    const getPullRequestCommits = call<any>('getPullRequestCommits', TypeInfo.GitCommitRef, true);
    const getPullRequestStatuses = call<any>('getPullRequestStatuses', TypeInfo.GitPullRequestStatus, true);
    const getStatuses = call<any>('getStatuses', TypeInfo.GitStatus, true);
    return {
        getRepository: (repositoryId, project) => getRepository({ project, repositoryId }),
        async getPullRequests(repositoryId, searchCriteria, project, maxCommentLength, skip, top) {
            if (searchCriteria == null) throw new TypeError('searchCriteria can not be null or undefined');
            return getPullRequests({ project, repositoryId, searchCriteria, maxCommentLength, $skip: skip, $top: top });
        },
        getPullRequestById: (pullRequestId, project) => getPullRequestById({ project, pullRequestId }),
        createPullRequest: (pr, repositoryId, project, supportsIterations) =>
            createPullRequest({ project, repositoryId, supportsIterations }, pr),
        updatePullRequest: (pr, repositoryId, pullRequestId, project) =>
            updatePullRequest({ project, repositoryId, pullRequestId }, pr),
        createThread: (thread, repositoryId, pullRequestId, project) =>
            createThread({ project, repositoryId, pullRequestId }, thread),
        getThreads: (repositoryId, pullRequestId, project, iteration, baseIteration) =>
            getThreads({ project, repositoryId, pullRequestId, $iteration: iteration, $baseIteration: baseIteration }),
        updateThread: (thread, repositoryId, pullRequestId, threadId, project) =>
            updateThread({ project, repositoryId, pullRequestId, threadId }, thread),
        createComment: (comment, repositoryId, pullRequestId, threadId, project) =>
            createComment({ project, repositoryId, pullRequestId, threadId }, comment),
        createPullRequestReviewer: (reviewer, repositoryId, pullRequestId, reviewerId, project) =>
            createPullRequestReviewer({ project, repositoryId, pullRequestId, reviewerId }, reviewer),
        createPullRequestReviewers: (reviewers, repositoryId, pullRequestId, project) =>
            createPullRequestReviewers({ project, repositoryId, pullRequestId }, reviewers),
        getPullRequestReviewers: (repositoryId, pullRequestId, project) =>
            getPullRequestReviewers({ project, repositoryId, pullRequestId }),
        getPullRequestIterations: (repositoryId, pullRequestId, project, includeCommits) =>
            getPullRequestIterations({ project, repositoryId, pullRequestId, includeCommits }),
        getPullRequestIterationChanges: (repositoryId, pullRequestId, iterationId, project, top, skip, compareTo) =>
            getPullRequestIterationChanges({
                project, repositoryId, pullRequestId, iterationId, $top: top, $skip: skip, $compareTo: compareTo,
            }),
        getRefs: (repositoryId, project, filter, includeLinks, includeStatuses, includeMyBranches, latestStatusesOnly, peelTags, filterContains) =>
            getRefs({
                project, repositoryId, filter, includeLinks, includeStatuses, includeMyBranches, latestStatusesOnly,
                peelTags, filterContains,
            }),
        getPullRequestCommits: (repositoryId, pullRequestId, project) =>
            getPullRequestCommits({ project, repositoryId, pullRequestId }),
        getPullRequestStatuses: (repositoryId, pullRequestId, project) =>
            getPullRequestStatuses({ project, repositoryId, pullRequestId }),
        getStatuses: (commitId, repositoryId, project, top, skip, latestOnly) =>
            getStatuses({ project, commitId, repositoryId, top, skip, latestOnly }),
        getItemText: async (repositoryId, path, project, ...rest) =>
            stream(client, 'git.getItemText', itemParams(repositoryId, path, project, rest)),
        getItemContent: async (repositoryId, path, project, ...rest) =>
            stream(client, 'git.getItemContent', itemParams(repositoryId, path, project, rest)),
    };
}

function buildApi(client: NativeAdoRestClient): AdoBuildApi {
    // `TypeInfo.Timeline` only revives dates and enums; records keep the JSON strings.
    const getBuildTimeline = json<any>(client, 'build.getBuildTimeline', null, false);
    const getBuildLogLines = json<any>(client, 'build.getBuildLogLines', null, true);
    return {
        getBuildTimeline: (project, buildId, timelineId, changeId, planId) =>
            getBuildTimeline({ project, buildId, timelineId, changeId, planId }),
        getBuildLogLines: (project, buildId, logId, startLine, endLine) =>
            getBuildLogLines({ project, buildId, logId, startLine, endLine }),
    };
}

function policyApi(client: NativeAdoRestClient): AdoPolicyApi {
    // `TypeInfo.PolicyEvaluationRecord` only revives dates and the status enum, which arrives as a number.
    const getPolicyEvaluations = json<any>(client, 'policy.getPolicyEvaluations', null, true);
    return {
        async getPolicyEvaluations(project, artifactId, includeNotApplicable, top, skip) {
            if (artifactId == null) throw new TypeError('artifactId can not be null or undefined');
            return getPolicyEvaluations({ project, artifactId, includeNotApplicable, $top: top, $skip: skip });
        },
    };
}

/** `fields && fields.join(",")`, as the SDK writes list parameters. */
const joined = (values: Array<string | number> | undefined) => values && values.join(',');

function workItemTrackingApi(client: NativeAdoRestClient): AdoWorkItemTrackingApi {
    const call = <T>(method: string, type: ContractType | null, isCollection: boolean) =>
        json<T>(client, `wit.${method}`, type, isCollection);
    const getWorkItem = call<any>('getWorkItem', null, false);
    const getWorkItems = call<any>('getWorkItems', null, true);
    const createWorkItem = call<any>('createWorkItem', null, false);
    const updateWorkItem = call<any>('updateWorkItem', null, false);
    const queryByWiql = call<any>('queryByWiql', TypeInfo.WorkItemTrackingWorkItemQueryResult, false);
    const getComments = call<any>('getComments', TypeInfo.WorkItemTrackingCommentList, false);
    const addComment = call<any>('addComment', TypeInfo.WorkItemTrackingComment, false);
    // `customHeaders` is accepted for the SDK's signature; the JSON Patch
    // content type it would set is part of the native method.
    return {
        getWorkItem: (id, fields, asOf, expand, project) =>
            getWorkItem({ project, id, fields: joined(fields), asOf, $expand: expand }),
        async getWorkItems(ids, fields, asOf, expand, errorPolicy, project) {
            if (ids == null) throw new TypeError('ids can not be null or undefined');
            return getWorkItems({ project, ids: joined(ids), fields: joined(fields), asOf, $expand: expand, errorPolicy });
        },
        createWorkItem: (_customHeaders, document, project, type, validateOnly, bypassRules, suppressNotifications, expand) =>
            createWorkItem({ project, type, validateOnly, bypassRules, suppressNotifications, $expand: expand }, document),
        updateWorkItem: (_customHeaders, document, id, project, validateOnly, bypassRules, suppressNotifications, expand) =>
            updateWorkItem({ project, id, validateOnly, bypassRules, suppressNotifications, $expand: expand }, document),
        queryByWiql(wiql, teamContext, timePrecision, top) {
            const project = teamContext ? teamContext.projectId || teamContext.project : null;
            const team = teamContext ? teamContext.teamId || teamContext.team : null;
            return queryByWiql({ project, team, timePrecision, $top: top }, wiql);
        },
        getComments: (project, workItemId, top, continuationToken, includeDeleted, expand, order) =>
            getComments({ project, workItemId, $top: top, continuationToken, includeDeleted, $expand: expand, order }),
        addComment: (request, project, workItemId) => addComment({ project, workItemId }, request),
    };
}

/**
 * An {@link AdoConnection} on the native Azure DevOps client for an
 * organization URL and a bearer token (from `MicrosoftTokenProvider`). Like the
 * SDK's `WebApi`, it reads the organization's resource areas once, and each
 * `getGitApi()` / `getWorkItemTrackingApi()` returns a new area client that
 * reads that area's locations on first use.
 */
export function createAdoConnection(options: { orgUrl: string; token: string }): AdoConnection {
    const web = new NativeAdoRestClient({ baseUrl: options.orgUrl, token: options.token });
    const areaClient = async (areaId: string) =>
        new NativeAdoRestClient({ baseUrl: await web.resourceAreaUrl(areaId), token: options.token });
    return {
        getGitApi: async () => gitApi(await areaClient(GIT_AREA_ID)),
        getWorkItemTrackingApi: async () => workItemTrackingApi(await areaClient(WIT_AREA_ID)),
        getBuildApi: async () => buildApi(await areaClient(BUILD_AREA_ID)),
        getPolicyApi: async () => policyApi(await areaClient(POLICY_AREA_ID)),
    };
}
