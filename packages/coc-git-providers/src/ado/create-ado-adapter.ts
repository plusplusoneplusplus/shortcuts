import type { IPullRequestsService } from '../providers/interfaces';
import { AdoPullRequestsService } from './pull-requests-service';
import { AdoPullRequestsAdapter, type AdoCurrentUserId } from './ado-pull-requests-adapter';
import { createAdoConnection } from './rest-client';

/**
 * Always uses a bearer token (Azure CLI-issued access token), on coc-native's
 * Rust Azure DevOps client.
 *
 * The connection keeps its sockets alive, so an adapter that is reused (see
 * `ProviderFactory`) pays the TLS handshake and the resource-area and
 * location lookups once rather than on every request.
 */
export function createAdoPullRequestsAdapter(params: {
    orgUrl: string;
    token: string;
    project?: string;
    repo?: string;
    /** The user's ADO identity id, or a lookup run the first time a call needs it. */
    currentUserId?: AdoCurrentUserId;
}): IPullRequestsService {
    const connection = createAdoConnection({ orgUrl: params.orgUrl, token: params.token });
    const service = new AdoPullRequestsService(connection);
    return new AdoPullRequestsAdapter(service, params.project, params.repo, params.currentUserId);
}
