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

export type CanonicalOriginProvider = CanonicalOriginIdentity['provider'];
