/** Generated from coc-native's Rust bindings by build:native:core. Do not edit. */

export interface CanonicalOriginInput {
  remoteUrl?: string | null
  workspaceId?: string | null
}

export interface CanonicalOriginIdentity {
  originId: string
  provider: 'github' | 'azure-devops' | 'git' | 'local'
  remoteUrl: string | null
  normalizedRemoteUrl: string | null
  workspaceId?: string
  owner?: string
  repo?: string
  org?: string
  project?: string
  remoteHash?: string
}

export interface RepoIdentityInput {
  remoteUrl?: string | null
  name?: string | null
  rootPath?: string | null
}

export interface RepoIdentity {
  normalizedOrigin: string | null
  repoName: string
}

export interface PrIdentity {
  provider: 'github' | 'ado'
  host: string
  repoPath: string
  number: number
  url: string
  workspaceId?: string
  originId?: string
}

export interface AutoMergeNotice {
  warning: string
  reason?: string
}

export interface DetectedPullRequest {
  number: number
  url: string
  provider: 'github' | 'azure-devops' | 'unknown'
  owner?: string
  repo?: string
  organization?: string
  project?: string
  toolCallId: string
  autoMergeNotice?: AutoMergeNotice
}

export interface ToolCallLike {
  id: string
  toolName?: string
  name?: string
  args?: unknown
  result?: unknown
  status?: string
}

export interface PullRequestDetectionOptions {
  remoteUrl?: string | null
}

export interface PullRequestSortable {
  createdAt?: string | Date | null
  number?: number
  id?: number | string
}

export type CanonicalOriginProvider = CanonicalOriginIdentity['provider'];
