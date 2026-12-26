import * as net from 'net';

/** A TCP hop between the two servers (the tunnel) that can be cut and restored while both keep running. */
export async function tcpHop(target: string | (() => string)): Promise<{ url: string; cut(): Promise<void>; restore(): Promise<void>; close(): Promise<void> }> {
    const sockets = new Set<net.Socket>();
    let server: net.Server | undefined;
    let port = 0;
    const listen = async () => {
        server = net.createServer(client => {
            const upstream = net.connect(Number(new URL(typeof target === 'string' ? target : target()).port), '127.0.0.1');
            for (const s of [client, upstream]) { sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => {}); }
            client.pipe(upstream).pipe(client);
            // A pipe passes on an end, not a lost or refused connection.
            client.on('close', () => upstream.destroy());
            upstream.on('close', () => client.destroy());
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
