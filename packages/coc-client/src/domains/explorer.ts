import type {
  ExplorerBlobResponse,
  ExplorerContentReplaceFile,
  ExplorerContentReplaceOptions,
  ExplorerContentReplaceResponse,
  RepoInfo,
} from '../contracts';
import type { CocRequestOptions, RequestAdapter } from '../types';
import { encodePathSegment } from '../url';

function repoPath(repoId: string, suffix = ''): string {
  return `/repos/${encodePathSegment(repoId)}${suffix}`;
}

export class ExplorerClient {
  constructor(private readonly transport: RequestAdapter) {}

  listRepos(): Promise<RepoInfo[]> {
    return this.transport.request<RepoInfo[]>('/repos');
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
