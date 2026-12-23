/** What `coc-server`'s GetServer (`rust/server/src/services/server_info.rs`) asks this server. */
import { toJson } from '@bufbuild/protobuf';
import { ServerSchema } from '@plusplusoneplusplus/coc-api';
import type { FrontRegistration } from '../front-events';
import { serverFacts, type ServerServiceDeps } from './server-service';

export interface ServerInfoFrontDeps {
    server: ServerServiceDeps;
    /** Every RPC this server serves. */
    methods: () => string[];
}

export function serverInfoFrontRegistration(deps: ServerInfoFrontDeps): FrontRegistration {
    return {
        queries: {
            /** The `Server` fields only this process knows; the named parts when `coc-server` has no store for them. */
            'server-info': async ({ dataStats, voice, chatCount }) => toJson(ServerSchema, await serverFacts(deps.server, deps.methods(), {
                dataStats: dataStats === true, voice: voice === true, chatCount: chatCount === true,
            })),
        },
    };
}
