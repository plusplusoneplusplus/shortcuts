/**
 * Delegates transport behavior to the dashboard's api/coc-client.
 */

import { requestSpaApi } from '../api/cocClient';

export async function fetchApi(path: string, options?: RequestInit): Promise<any> {
    return requestSpaApi(path, options);
}
