import type {
  ExplorerContentSearchOptions,
  ExplorerRepoGroupContentSearchResponse,
  ExplorerRepoGroupSearchResponse,
  ExplorerSearchOptions,
} from '@plusplusoneplusplus/coc-shared/coc';
import type { CocRequestOptions, RequestAdapter } from '../types';
import { encodePathSegment } from '../url';

function repoGroupPath(groupId: string, suffix = ''): string {
  return `/repo-groups/${encodePathSegment(groupId)}${suffix}`;
}

function serializeSearchOptions(query: string, options?: ExplorerSearchOptions): CocRequestOptions['query'] {
  return {
    q: query,
    limit: options?.limit,
    showIgnored: options?.showIgnored,
  };
}

function serializeContentSearchOptions(
  query: string,
  options?: ExplorerContentSearchOptions,
): CocRequestOptions['query'] {
  return {
    q: query,
    path: options?.path,
    caseSensitive: options?.caseSensitive,
    wholeWord: options?.wholeWord,
    regex: options?.regex,
    showIgnored: options?.showIgnored,
    fileScope: options?.fileScope,
    includeUntracked: options?.includeUntracked,
    include: options?.include,
    exclude: options?.exclude,
    limit: options?.limit,
  };
}

export class ExplorerClient {
  constructor(private readonly transport: RequestAdapter) {}

  /**
   * Search every live member of a repo group through the group-owning server.
   *
   * Call this method on the client selected for the group owner. A member
   * workspace id is result identity only and must not choose the transport.
   */
  searchRepoGroupFiles(
    groupId: string,
    query: string,
    options?: ExplorerSearchOptions & Pick<CocRequestOptions, 'signal'>,
  ): Promise<ExplorerRepoGroupSearchResponse> {
    return this.transport.request<ExplorerRepoGroupSearchResponse>(repoGroupPath(groupId, '/search'), {
      query: serializeSearchOptions(query, options),
      signal: options?.signal,
    });
  }

  /**
   * Full-text search across every live member of a repo group.
   *
   * Like {@link searchRepoGroupFiles}, call this on the client selected for the
   * group owner: the group-owning server resolves membership and fans out, so a
   * member workspace id in the answer is identity only and never a transport
   * choice. A member that fails is reported in `failures` rather than failing
   * the whole query.
   */
  searchRepoGroupContent(
    groupId: string,
    query: string,
    options?: ExplorerContentSearchOptions & Pick<CocRequestOptions, 'signal'>,
  ): Promise<ExplorerRepoGroupContentSearchResponse> {
    return this.transport.request<ExplorerRepoGroupContentSearchResponse>(repoGroupPath(groupId, '/search/content'), {
      query: serializeContentSearchOptions(query, options),
      signal: options?.signal,
    });
  }
}
