import * as fs from 'fs';
import * as path from 'path';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import type { ConnectRouter } from '@connectrpc/connect';
import { API_VERSION, GetServerResponseSchema, ServerSchema, ServerService, servedMethods } from '@plusplusoneplusplus/coc-api';

export interface ServerServiceDeps {
    /** Current display name (configured server name or short host name). */
    getName: () => string;
    version: string;
    identity: string;
    startedAt: Date;
    /** Global `chat.usageLimitAutoRetry` (default on). */
    usageLimitAutoRetry?: () => boolean;
    /** The data directory this process uses. */
    dataDir?: string;
    /** The config file SettingService writes at SERVER scope. */
    configFilePath?: () => string;
}

/**
 * Registers ServerService. `Server.methods` is read from the router when a
 * client asks, so it includes services registered after this one.
 */

export function registerServerService(router: ConnectRouter, deps: ServerServiceDeps): void {
    router.service(ServerService, {
        getServer() {
            return create(GetServerResponseSchema, {
                server: create(ServerSchema, {
                    name: deps.getName(),
                    version: deps.version,
                    identity: deps.identity,
                    startedAt: timestampFromDate(deps.startedAt),
                    apiVersion: API_VERSION,
                    usageLimitAutoRetry: deps.usageLimitAutoRetry?.() ?? true,
                    dataDir: deps.dataDir ?? '',
                    configFilePath: deps.configFilePath?.() ?? '',
                    methods: servedMethods(router),
                }),
            });
        },
    });
}

/** The CoC package version (src/ and dist/ both sit three levels below package.json). */
export function readCocVersion(): string {
    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'package.json'), 'utf8'));
        return typeof pkg.version === 'string' ? pkg.version : '';
    } catch {
        return '';
    }
}
