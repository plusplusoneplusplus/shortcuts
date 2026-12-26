import * as net from 'net';

/** A TCP hop between the two servers (the tunnel) that can be cut and restored while both keep running. */
export async function tcpHop(target: string | (() => string)): Promise<{ url: string; cut(): Promise<void>; restore(): Promise<void>; close(): Promise<void> }> {
    const sockets = new Set<net.Socket>();
    let server: net.Server | undefined;
    let port = 0;
    const listen = async () => {
        server = net.createServer(client => {
            const upPort = Number(new URL(typeof target === 'string' ? target : target()).port);
            const upstream = net.connect(upPort, '127.0.0.1');
            const t0 = Date.now();
            const log = (what: string) => require('fs').appendFileSync(require('path').join(require('os').tmpdir(), 'pm-diag.log'), `HOP ${new Date().toISOString()} client ${client.remotePort} up ${upPort}: ${what} (+${Date.now() - t0}ms)\n`);
            log('accepted');
            upstream.on('connect', () => log(`upstream connected from ${upstream.localPort}`));
            for (const [name, s] of [['client', client], ['upstream', upstream]] as const) {
                for (const ev of ['end', 'close', 'finish']) s.on(ev, () => log(`${name} ${ev}`));
                s.on('error', (e: Error) => log(`${name} error ${e.message}`));
            }
            for (const s of [client, upstream]) { sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => {}); }
            client.pipe(upstream).pipe(client);
        });
        await new Promise<void>(resolve => server!.listen(port, '127.0.0.1', resolve));
        port = (server!.address() as net.AddressInfo).port;
    };
    const cut = async () => {
        const closing = server;
        server = undefined;
        for (const s of sockets) {s.destroy();}
        if (closing) {await new Promise<void>(resolve => closing.close(() => resolve()));}
    };
    await listen();
    return { url: `http://127.0.0.1:${port}`, cut, restore: listen, close: cut };
}
