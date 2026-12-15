import type {
  ExplorerBlobResponse,
  ExplorerContentReplaceFile,
  ExplorerContentReplaceOptions,
  ExplorerContentReplaceResponse,
  ExplorerContentSearchOptions,
  ExplorerRepoGroupContentSearchResponse,
  ExplorerRepoGroupSearchResponse,
  ExplorerSearchOptions,
  RepoInfo,
} from '@plusplusoneplusplus/coc-shared/coc';
import type { CocRequestOptions, RequestAdapter } from '../types';
import { encodePathSegment } from '../url';

function repoPath(repoId: string, suffix = ''): string {
  return `/repos/${encodePathSegment(repoId)}${suffix}`;
}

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

  listRepos(): Promise<RepoInfo[]> {
    return this.transport.request<RepoInfo[]>('/repos');
  }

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

  /**
   * Rewrite the matched spans a FileService content search returned.
   *
   * The spans are sent back verbatim — path, line, the line's text at search
   * time and the matched columns — so only what the user is looking at is
   * written, and a file that changed underneath the search is skipped and
   * reported rather than overwritten.
   */
  replaceContent(
    repoId: string,
    query: string,
    replacement: string,
    files: ExplorerContentReplaceFile[],
    options?: ExplorerContentReplaceOptions,
  ): Promise<ExplorerContentReplaceResponse> {
    return this.transport.request<ExplorerContentReplaceResponse>(repoPath(repoId, '/search/replace'), {
      method: 'POST',
      body: {
        query,
        replacement,
        files,
        caseSensitive: options?.caseSensitive ?? false,
        wholeWord: options?.wholeWord ?? false,
        regex: options?.regex ?? false,
        preserveCase: options?.preserveCase ?? false,
      },
    });
  }

  reveal(repoId: string, path: string): Promise<void> {
    return this.transport.request<void>(repoPath(repoId, '/reveal'), {
      query: { path },
    });
  }

  readTrustedBlob(path: string, options?: Pick<CocRequestOptions, 'signal'>): Promise<ExplorerBlobResponse> {
    return this.transport.request<ExplorerBlobResponse>('/fs/blob', {
      query: { path },
      signal: options?.signal,
    });
  }
}
