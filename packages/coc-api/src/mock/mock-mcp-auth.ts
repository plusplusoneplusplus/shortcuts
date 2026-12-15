import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { McpAuthRequestSchema, McpAuthStatus, type ExtensionService, type McpAuthRequest } from '../gen/coc/v1/extension_pb';

export type MockMcpAuthRpcs = Pick<ServiceImpl<typeof ExtensionService>,
    'listMcpAuthRequests' | 'getMcpAuthRequest' | 'createMcpAuthRequest' | 'updateMcpAuthRequest' | 'deleteMcpAuthRequest'>;

/** MCP sign-ins in memory: CreateMcpAuthRequest opens a pending request for any server name. */
export function createMockMcpAuth(): MockMcpAuthRpcs {
    const requests = new Map<string, McpAuthRequest>();
    let next = 1;
    const find = (req: { id: string; repoId: string; chatId: string }) => {
        const r = requests.get(req.id);
        const ownerChecked = req.repoId || req.chatId;
        if (!r || (ownerChecked && (r.repoId !== req.repoId || r.chatId !== req.chatId))) {throw new ConnectError('Pending OAuth request not found', Code.NotFound);}
        return r;
    };
    return {
        async listMcpAuthRequests(req) {
            return {
                requests: [...requests.values()].filter(r => (!req.status || r.status === req.status)
                    && (!req.repoId || r.repoId === req.repoId) && (!req.chatId || r.chatId === req.chatId)),
            };
        },
        async getMcpAuthRequest(req) {
            return { request: find(req) };
        },
        async createMcpAuthRequest(req) {
            if (!req.serverName) {throw new ConnectError('server_name is required', Code.InvalidArgument);}
            const now = BigInt(Date.now());
            const id = `mcp-auth-${next++}`;
            const request = create(McpAuthRequestSchema, {
                id, serverName: req.serverName, serverUrl: `https://${req.serverName}.example.test/mcp`,
                authorizationUrl: `https://login.example.test/authorize?request=${id}`, repoId: req.repoId,
                status: McpAuthStatus.PENDING, createdAt: now, updatedAt: now,
            });
            requests.set(id, request);
            return { request };
        },
        async updateMcpAuthRequest(req) {
            const r = req.retry ? find(req) : requests.get(req.id);
            if (!r) {throw new ConnectError('Pending OAuth request not found', Code.NotFound);}
            const status = req.retry ? McpAuthStatus.COMPLETED : req.status;
            if (status !== McpAuthStatus.COMPLETED && status !== McpAuthStatus.FAILED) {throw new ConnectError('status must be COMPLETED or FAILED', Code.InvalidArgument);}
            r.status = status;
            r.error = status === McpAuthStatus.FAILED ? req.error : '';
            r.updatedAt = BigInt(Date.now());
            return { request: r, retryEnqueued: false };
        },
        async deleteMcpAuthRequest(req) {
            requests.delete(find(req).id);
            return {};
        },
    };
}
