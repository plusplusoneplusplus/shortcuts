/**
 * @plusplusoneplusplus/coc-git-providers
 *
 * CoC's hosting-provider layer: the provider-neutral pull request / work item
 * interfaces, the GitHub and Azure DevOps adapters behind them, and the
 * factory that picks one from a git remote URL.
 */

// ============================================================================
// ADO (Azure DevOps)
// ============================================================================

export * from './ado';
export { createAdoPullRequestsAdapter } from './ado/create-ado-adapter';

// ============================================================================
// Provider Abstractions (pull requests + work items)
// ============================================================================

export {
    ProviderType,
    type Identity as ProviderIdentity,
    type Comment as ProviderComment,
    type CommentThread as ProviderCommentThread,
    type CommentThreadStatus,
    type PullRequestStatus as ProviderPullRequestStatus,
    type ReviewVote,
    type Reviewer,
    type PullRequestCommit,
    type PullRequest as ProviderPullRequest,
    type PullRequestCommit as ProviderPullRequestCommit,
    type CheckStatus as ProviderCheckStatus,
    type CheckSource as ProviderCheckSource,
    type PullRequestCheck as ProviderPullRequestCheck,
    type PullRequestAutoMerge as ProviderPullRequestAutoMerge,
    type AutoMergeState as ProviderAutoMergeState,
    type AutoMergeBlockedReason as ProviderAutoMergeBlockedReason,
    type WorkItem as ProviderWorkItem,
    type SearchCriteria as ProviderSearchCriteria,
    type CreatePullRequestInput,
    type UpdatePullRequestInput,
    type CreateWorkItemInput,
    type UpdateWorkItemInput,
    type ReviewCommentPosition,
    type NewReviewComment,
    type ReviewEvent,
    type SubmitReviewInput,
    type SubmittedReview,
    type CreateReviewThreadInput,
    type CheckLog,
    type MergePullRequestInput,
    type MergePullRequestResult,
    PullRequestPreconditionError,
    AutoMergeRefusedError,
    type AutoMergeRefusalReason,
} from './providers';

export type {
    IProviderConfig,
    AdoProviderConfig,
    GitHubProviderConfig,
    IPullRequestsService,
    IWorkItemsService,
} from './providers';

// ============================================================================
// GitHub
// ============================================================================

export * from './github';

// ============================================================================
// Connected accounts (multi-account GitHub / Azure DevOps)
// ============================================================================

export * from './accounts';

// ============================================================================
// Provider factory (remote URL -> service)
// ============================================================================

export {
    ProviderFactory,
    resetProviderServicesForTests,
    type AdoNoCredentialsSentinel,
    type GitProvidersCredentials,
    type PullRequestsServiceOptions,
} from './provider-factory';
