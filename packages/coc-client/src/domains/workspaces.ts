import type {
  BrowseWorkspaceFoldersOptions,
  BrowseWorkspaceFoldersResponse,
} from '@plusplusoneplusplus/coc-shared/coc';
import type { CocRequestOptions, RequestAdapter } from '../types';
import { encodePathSegment } from '../url';

function serializeBrowseOptions(path: string, options?: BrowseWorkspaceFoldersOptions): CocRequestOptions['query'] {
  return {
    path,
    showHidden: options?.showHidden,
  };
}

/**
 * What is left of the workspace REST client: folder browsing and
 * instructions. The registry itself (list, register, update, delete, discover,
 * active report) is on ProjectService.
 */
export class WorkspacesClient {
  constructor(private readonly transport: RequestAdapter) {}

  browseFolders(path: string, options?: BrowseWorkspaceFoldersOptions): Promise<BrowseWorkspaceFoldersResponse> {
    return this.transport.request<BrowseWorkspaceFoldersResponse>('/fs/browse', {
      query: serializeBrowseOptions(path, options),
    });
  }

}
