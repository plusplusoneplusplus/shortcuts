/** What `coc-server`'s GetServer (`rust/server/src/services/server_info.rs`) asks this server. */
import { create, toJson } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { API_VERSION, ServerSchema } from '@plusplusoneplusplus/coc-api';
import { readBuildCommit } from '../core/build-metadata';
import type { FrontRegistration } from '../front-events';
import { backgroundCommandsTracker } from '../streaming/background-tasks-registry';

export interface ServerInfoFrontDeps {
    version: string;
    identity: string;
    startedAt: Date;
    /** The data directory this process uses. */
    dataDir: string;
    /** Content hash of the dashboard bundle served now. */
    dashboardBuild: () => string;
    /** Address the HTTP server is bound to. */
    bindAddress: string;
    /** Every RPC this server serves. */
    methods: () => string[];
}

export function serverInfoFrontRegistration(deps: ServerInfoFrontDeps): FrontRegistration {
    return {
        queries: {
            /** The `Server` fields only this process knows. */
            'server-info': async () => toJson(ServerSchema, create(ServerSchema, {
                version: deps.version,
                identity: deps.identity,
                startedAt: timestampFromDate(deps.startedAt),
                apiVersion: API_VERSION,
                dataDir: deps.dataDir,
                methods: deps.methods(),
                dashboardBuild: deps.dashboardBuild(),
                commit: readBuildCommit(),
                bindAddress: deps.bindAddress,
                // The zone cron schedules run in: the one `Date` uses in this process.
                timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                runningBackgroundCommands: backgroundCommandsTracker.total(),
            })),
        },
    };
}
