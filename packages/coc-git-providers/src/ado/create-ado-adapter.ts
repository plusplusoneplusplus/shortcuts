import * as azdev from 'azure-devops-node-api';
import type { IPullRequestsService } from '../providers/interfaces';
import { AdoPullRequestsService } from './pull-requests-service';
import { AdoPullRequestsAdapter, type AdoCurrentUserId } from './ado-pull-requests-adapter';

/**
 * Always uses a bearer auth handler (Azure CLI-issued access token).
 *
 * The connection keeps its sockets alive, so an adapter that is reused (see
 * `ProviderFactory`) pays the TLS handshake and the SDK's resource-area and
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
    const authHandler = azdev.getBearerHandler(params.token);
    const connection = new azdev.WebApi(params.orgUrl, authHandler, { keepAlive: true });
    const service = new AdoPullRequestsService(connection);
    return new AdoPullRequestsAdapter(service, params.project, params.repo, params.currentUserId);
}
