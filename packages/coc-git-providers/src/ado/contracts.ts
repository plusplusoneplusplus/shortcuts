/* eslint-disable */
/**
 * Generated from `azure-devops-node-api` by `scripts/generate-ado-contracts.mjs`. Do not edit.
 *
 * The SDK enums the ADO code uses as values (typed as the SDK's enums), and the
 * contract metadata the SDK deserializes responses with. Parity:
 * `test/ado/contracts.test.ts`.
 */

import type * as Git from 'azure-devops-node-api/interfaces/GitInterfaces';
import type { ContractEnum, ContractType } from './contract-serializer';

export const GitPullRequestMergeStrategy = {"1":"NoFastForward","2":"Squash","3":"Rebase","4":"RebaseMerge","NoFastForward":1,"Squash":2,"Rebase":3,"RebaseMerge":4} as unknown as typeof Git.GitPullRequestMergeStrategy;
export type GitPullRequestMergeStrategy = Git.GitPullRequestMergeStrategy;
export const GitStatusState = {"0":"NotSet","1":"Pending","2":"Succeeded","3":"Failed","4":"Error","5":"NotApplicable","6":"PartiallySucceeded","NotSet":0,"Pending":1,"Succeeded":2,"Failed":3,"Error":4,"NotApplicable":5,"PartiallySucceeded":6} as unknown as typeof Git.GitStatusState;
export type GitStatusState = Git.GitStatusState;
export const GitVersionType = {"0":"Branch","1":"Tag","2":"Commit","Branch":0,"Tag":1,"Commit":2} as unknown as typeof Git.GitVersionType;
export type GitVersionType = Git.GitVersionType;
export const PullRequestAsyncStatus = {"0":"NotSet","1":"Queued","2":"Conflicts","3":"Succeeded","4":"RejectedByPolicy","5":"Failure","NotSet":0,"Queued":1,"Conflicts":2,"Succeeded":3,"RejectedByPolicy":4,"Failure":5} as unknown as typeof Git.PullRequestAsyncStatus;
export type PullRequestAsyncStatus = Git.PullRequestAsyncStatus;
export const PullRequestStatus = {"0":"NotSet","1":"Active","2":"Abandoned","3":"Completed","4":"All","NotSet":0,"Active":1,"Abandoned":2,"Completed":3,"All":4} as unknown as typeof Git.PullRequestStatus;
export type PullRequestStatus = Git.PullRequestStatus;
export const VersionControlChangeType = {"0":"None","1":"Add","2":"Edit","4":"Encoding","8":"Rename","16":"Delete","32":"Undelete","64":"Branch","128":"Merge","256":"Lock","512":"Rollback","1024":"SourceRename","2048":"TargetRename","4096":"Property","8191":"All","None":0,"Add":1,"Edit":2,"Encoding":4,"Rename":8,"Delete":16,"Undelete":32,"Branch":64,"Merge":128,"Lock":256,"Rollback":512,"SourceRename":1024,"TargetRename":2048,"Property":4096,"All":8191} as unknown as typeof Git.VersionControlChangeType;
export type VersionControlChangeType = Git.VersionControlChangeType;

const Git_VersionControlChangeType: ContractEnum = { enumValues: {"none":0,"add":1,"edit":2,"encoding":4,"rename":8,"delete":16,"undelete":32,"branch":64,"merge":128,"lock":256,"rollback":512,"sourceRename":1024,"targetRename":2048,"property":4096,"all":8191} };
const Git_ItemContentType: ContractEnum = { enumValues: {"rawText":0,"base64Encoded":1} };
const Git_GitStatusState: ContractEnum = { enumValues: {"notSet":0,"pending":1,"succeeded":2,"failed":3,"error":4,"notApplicable":5,"partiallySucceeded":6} };
const Git_GitPullRequestMergeStrategy: ContractEnum = { enumValues: {"noFastForward":1,"squash":2,"rebase":3,"rebaseMerge":4} };
const Core_ProjectVisibility: ContractEnum = { enumValues: {"private":0,"organization":1,"public":2} };
const Git_PullRequestMergeFailureType: ContractEnum = { enumValues: {"none":0,"unknown":1,"caseSensitive":2,"objectTooLarge":3} };
const Git_PullRequestAsyncStatus: ContractEnum = { enumValues: {"notSet":0,"queued":1,"conflicts":2,"succeeded":3,"rejectedByPolicy":4,"failure":5} };
const Git_PullRequestStatus: ContractEnum = { enumValues: {"notSet":0,"active":1,"abandoned":2,"completed":3,"all":4} };
const Git_CommentType: ContractEnum = { enumValues: {"unknown":0,"text":1,"codeChange":2,"system":3} };
const Git_CommentThreadStatus: ContractEnum = { enumValues: {"unknown":0,"active":1,"fixed":2,"wontFix":3,"closed":4,"byDesign":5,"pending":6} };
const Git_IterationReason: ContractEnum = { enumValues: {"push":0,"forcePush":1,"create":2,"rebase":4,"unknown":8,"retarget":16,"resolveConflicts":32} };
const WorkItemTracking_QueryResultType: ContractEnum = { enumValues: {"workItem":1,"workItemLink":2} };
const WorkItemTracking_QueryType: ContractEnum = { enumValues: {"flat":1,"tree":2,"oneHop":3} };
const WorkItemTracking_CommentFormat: ContractEnum = { enumValues: {"markdown":0,"html":1} };
const WorkItemTracking_CommentReactionType: ContractEnum = { enumValues: {"like":0,"dislike":1,"heart":2,"hooray":3,"smile":4,"confused":5} };

const Git_GitPullRequest: ContractType = { fields: {} };
const Git_GitCommitRef: ContractType = { fields: {} };
const Git_GitUserDate: ContractType = { fields: {} };
const Git_GitChange: ContractType = { fields: {} };
const Git_ItemContent: ContractType = { fields: {} };
const Git_GitPushRef: ContractType = { fields: {} };
const Git_GitStatus: ContractType = { fields: {} };
const Git_GitPullRequestCompletionOptions: ContractType = { fields: {} };
const Git_GitForkRef: ContractType = { fields: {} };
const Git_GitRepository: ContractType = { fields: {} };
const Git_GitRepositoryRef: ContractType = { fields: {} };
const Core_TeamProjectReference: ContractType = { fields: {} };
const Git_GitPullRequestCommentThread: ContractType = { fields: {} };
const Git_Comment: ContractType = { fields: {} };
const Git_GitPullRequestIteration: ContractType = { fields: {} };
const Git_GitPullRequestChange: ContractType = { fields: {} };
const Git_GitPullRequestIterationChanges: ContractType = { fields: {} };
const Git_GitRef: ContractType = { fields: {} };
const Git_GitPullRequestStatus: ContractType = { fields: {} };
const WorkItemTracking_WorkItemQueryResult: ContractType = { fields: {} };
const WorkItemTracking_CommentList: ContractType = { fields: {} };
const WorkItemTracking_Comment: ContractType = { fields: {} };
const WorkItemTracking_CommentReaction: ContractType = { fields: {} };

Git_GitPullRequest.fields = {
    "closedDate": { isDate: true },
    "commits": { isArray: true, typeInfo: Git_GitCommitRef },
    "completionOptions": { typeInfo: Git_GitPullRequestCompletionOptions },
    "completionQueueTime": { isDate: true },
    "creationDate": { isDate: true },
    "forkSource": { typeInfo: Git_GitForkRef },
    "lastMergeCommit": { typeInfo: Git_GitCommitRef },
    "lastMergeSourceCommit": { typeInfo: Git_GitCommitRef },
    "lastMergeTargetCommit": { typeInfo: Git_GitCommitRef },
    "mergeFailureType": { enumType: Git_PullRequestMergeFailureType },
    "mergeStatus": { enumType: Git_PullRequestAsyncStatus },
    "repository": { typeInfo: Git_GitRepository },
    "status": { enumType: Git_PullRequestStatus },
};
Git_GitCommitRef.fields = {
    "author": { typeInfo: Git_GitUserDate },
    "changes": { isArray: true, typeInfo: Git_GitChange },
    "committer": { typeInfo: Git_GitUserDate },
    "push": { typeInfo: Git_GitPushRef },
    "statuses": { isArray: true, typeInfo: Git_GitStatus },
};
Git_GitUserDate.fields = {
    "date": { isDate: true },
};
Git_GitChange.fields = {
    "changeType": { enumType: Git_VersionControlChangeType },
    "newContent": { typeInfo: Git_ItemContent },
};
Git_ItemContent.fields = {
    "contentType": { enumType: Git_ItemContentType },
};
Git_GitPushRef.fields = {
    "date": { isDate: true },
};
Git_GitStatus.fields = {
    "creationDate": { isDate: true },
    "state": { enumType: Git_GitStatusState },
    "updatedDate": { isDate: true },
};
Git_GitPullRequestCompletionOptions.fields = {
    "mergeStrategy": { enumType: Git_GitPullRequestMergeStrategy },
};
Git_GitForkRef.fields = {
    "repository": { typeInfo: Git_GitRepository },
    "statuses": { isArray: true, typeInfo: Git_GitStatus },
};
Git_GitRepository.fields = {
    "creationDate": { isDate: true },
    "parentRepository": { typeInfo: Git_GitRepositoryRef },
    "project": { typeInfo: Core_TeamProjectReference },
};
Git_GitRepositoryRef.fields = {
    "project": { typeInfo: Core_TeamProjectReference },
};
Core_TeamProjectReference.fields = {
    "lastUpdateTime": { isDate: true },
    "visibility": { enumType: Core_ProjectVisibility },
};
Git_GitPullRequestCommentThread.fields = {
    "comments": { isArray: true, typeInfo: Git_Comment },
    "lastUpdatedDate": { isDate: true },
    "publishedDate": { isDate: true },
    "status": { enumType: Git_CommentThreadStatus },
};
Git_Comment.fields = {
    "commentType": { enumType: Git_CommentType },
    "lastContentUpdatedDate": { isDate: true },
    "lastUpdatedDate": { isDate: true },
    "publishedDate": { isDate: true },
};
Git_GitPullRequestIteration.fields = {
    "changeList": { isArray: true, typeInfo: Git_GitPullRequestChange },
    "commits": { isArray: true, typeInfo: Git_GitCommitRef },
    "commonRefCommit": { typeInfo: Git_GitCommitRef },
    "createdDate": { isDate: true },
    "push": { typeInfo: Git_GitPushRef },
    "reason": { enumType: Git_IterationReason },
    "sourceRefCommit": { typeInfo: Git_GitCommitRef },
    "targetRefCommit": { typeInfo: Git_GitCommitRef },
    "updatedDate": { isDate: true },
};
Git_GitPullRequestChange.fields = {
    "changeType": { enumType: Git_VersionControlChangeType },
    "newContent": { typeInfo: Git_ItemContent },
};
Git_GitPullRequestIterationChanges.fields = {
    "changeEntries": { isArray: true, typeInfo: Git_GitPullRequestChange },
};
Git_GitRef.fields = {
    "statuses": { isArray: true, typeInfo: Git_GitStatus },
};
Git_GitPullRequestStatus.fields = {
    "creationDate": { isDate: true },
    "state": { enumType: Git_GitStatusState },
    "updatedDate": { isDate: true },
};
WorkItemTracking_WorkItemQueryResult.fields = {
    "asOf": { isDate: true },
    "queryResultType": { enumType: WorkItemTracking_QueryResultType },
    "queryType": { enumType: WorkItemTracking_QueryType },
};
WorkItemTracking_CommentList.fields = {
    "comments": { isArray: true, typeInfo: WorkItemTracking_Comment },
};
WorkItemTracking_Comment.fields = {
    "createdDate": { isDate: true },
    "createdOnBehalfDate": { isDate: true },
    "format": { enumType: WorkItemTracking_CommentFormat },
    "modifiedDate": { isDate: true },
    "reactions": { isArray: true, typeInfo: WorkItemTracking_CommentReaction },
};
WorkItemTracking_CommentReaction.fields = {
    "type": { enumType: WorkItemTracking_CommentReactionType },
};

/** Response contracts, by SDK interface name. */
export const TypeInfo = {
    GitPullRequest: Git_GitPullRequest,
    GitPullRequestCommentThread: Git_GitPullRequestCommentThread,
    GitPullRequestIteration: Git_GitPullRequestIteration,
    GitPullRequestIterationChanges: Git_GitPullRequestIterationChanges,
    GitRef: Git_GitRef,
    GitCommitRef: Git_GitCommitRef,
    GitPullRequestStatus: Git_GitPullRequestStatus,
    GitStatus: Git_GitStatus,
    GitRepository: Git_GitRepository,
    WorkItemTrackingWorkItemQueryResult: WorkItemTracking_WorkItemQueryResult,
    WorkItemTrackingCommentList: WorkItemTracking_CommentList,
    WorkItemTrackingComment: WorkItemTracking_Comment,
};
