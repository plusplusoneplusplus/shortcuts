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
    /** Content hash of the dashboard bundle served now. */
    dashboardBuild?: () => string;
    /** Number of chats (processes) in the store. */
    chatCount?: () => Promise<number>;
}

/** The commit this build was made from ("dev" when build-info.ts was not generated). */
export function readBuildCommit(): string {
    try {
        const info = require('../core/build-info');
        return typeof info.BUILD_COMMIT === 'string' ? info.BUILD_COMMIT : 'dev';
    } catch {
        return 'dev';
    }
}

/**
 * Registers ServerService. `Server.methods` is read from the router when a
 * client asks, so it includes services registered after this one.
 */

export function registerServerService(router: ConnectRouter, deps: ServerServiceDeps): void {
    router.service(ServerService, {
        async getServer() {
            const chatCount = await deps.chatCount?.() ?? 0;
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
                    dashboardBuild: deps.dashboardBuild?.() ?? '',
                    chatCount: BigInt(chatCount),
                    commit: readBuildCommit(),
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
