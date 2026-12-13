import { startMockCocServer } from './server';

function arg(name: string): string | undefined {
    const index = process.argv.indexOf(`--${name}`);
    return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
    const server = await startMockCocServer({
        port: arg('port') ? Number(arg('port')) : undefined,
        host: arg('host'),
        replyDelayMs: arg('reply-delay') ? Number(arg('reply-delay')) : undefined,
    });
    console.log(`Mock CoC server on ${server.url}/rpc (Ctrl+C to stop)`);
    const stop = () => { void server.close().then(() => process.exit(0)); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
}

void main();
