/**
 * Running behind `coc-server`, the Rust front (packages/coc-native/rust/server).
 *
 * The front owns the public port and proxies every request to this server on a
 * loopback port, so every request reaches Node from 127.0.0.1. It says who the
 * real client was: it starts this process with a random per-launch secret in
 * `COC_FRONT_SECRET` and adds `X-Coc-Front: <secret>` plus the client's
 * address as the last `X-Forwarded-For` entry to every request it proxies,
 * dropping any `X-Coc-Front` a client sent. {@link clientAddress} believes
 * `X-Forwarded-For` only on a loopback connection that carries the secret, so
 * a client that connects directly cannot claim another address.
 *
 * This server binds a free loopback port and names it to the front on the
 * internal channel (server/index.ts), so the front never proxies to a server it
 * did not start.
 *
 * The front also says where it listens (`COC_FRONT_HOST`, `COC_FRONT_PORT`):
 * that is the address clients, phones and tunnels use, so the server reports
 * and derives ports from it rather than from its own loopback port.
 *
 * The front also serves an internal channel for store calls on its own
 * loopback port (`COC_FRONT_INTERNAL_PORT`), authenticated with the same
 * secret; {@link takeFrontConfig} points coc-native's `internalChannel()` at
 * it. Stores the front owns are called there.
 *
 * {@link takeFrontConfig} reads the variables and removes the secret and the
 * internal port from the environment, so the agents, terminals and tools this
 * server starts never inherit them.
 */
import * as crypto from 'crypto';
import type * as http from 'http';

import { configureInternalChannel, internalChannel, INTERNAL_PORT_ENV, prepareProcessDatabase } from '@plusplusoneplusplus/coc-native';

export const FRONT_HEADER = 'x-coc-front';
/** A phone's credential. coc-server's gate has checked it (`rust/server/src/phone_ports.rs`). */
export const DEVICE_HEADER = 'x-coc-device';
/**
 * Marks a request that another CoC server relays for a phone (see
 * `rust/server/src/remote_relay.rs`), whose own credential stays behind. It only takes
 * rights away, so nothing is gained by sending it.
 */
export const RELAYED_PHONE_HEADER = 'x-coc-phone';
export const FRONT_SECRET_ENV = 'COC_FRONT_SECRET';
export const FRONT_HOST_ENV = 'COC_FRONT_HOST';
export const FRONT_PORT_ENV = 'COC_FRONT_PORT';

export interface FrontConfig {
    /** The address the front listens on; clients see this server there. */
    host: string;
    port: number;
}

let secret: Buffer | undefined;

/**
 * Read the front's variables from `env` (once, at server start) and trust its
 * forwarded client addresses from then on. Answers the front's public address,
 * or undefined when this server is not behind a front.
 */
export function takeFrontConfig(env: NodeJS.ProcessEnv = process.env): FrontConfig | undefined {
    const value = env[FRONT_SECRET_ENV];
    delete env[FRONT_SECRET_ENV];
    if (value) {setFrontSecret(value);}
    connectInternalChannel(value, env);
    delete env[INTERNAL_PORT_ENV];
    const host = env[FRONT_HOST_ENV];
    const port = Number(env[FRONT_PORT_ENV]);
    // Read once: agents' shells inherit this environment and have no use for them.
    delete env[FRONT_HOST_ENV];
    delete env[FRONT_PORT_ENV];
    if (!value || !host || !isPort(port)) {return undefined;}
    return { host, port };
}

function connectInternalChannel(secret: string | undefined, env: NodeJS.ProcessEnv): void {
    const port = Number(env[INTERNAL_PORT_ENV]);
    configureInternalChannel(secret && isPort(port) ? { port, secret } : undefined);
}

/**
 * Call before the process store in `dataDir` is opened, which is before
 * {@link takeFrontConfig}: when coc-server owns the chat database, it opens and
 * upgrades it first. Fails when coc-server owns it and is not there.
 */
export async function prepareChatDatabase(dataDir: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
    connectInternalChannel(env[FRONT_SECRET_ENV], env);
    await prepareProcessDatabase(dataDir);
}

/**
 * Call `stop` once the front that started this server is gone, however it
 * ended: nobody can reach this server then, and a new front starts another one
 * on the same data. Does nothing when there is no front.
 */
export function onFrontGone(stop: () => void): void {
    const channel = internalChannel();
    if (!channel.configured) {return;}
    channel.gone().then(stop, (error: Error) => {
        process.stderr.write(`[front] Cannot tell when coc-server stops: ${error.message}\n`);
    });
}

function isPort(port: number): boolean {
    return Number.isInteger(port) && port > 0 && port <= 65535;
}

/** Trust `X-Forwarded-For` on requests carrying this secret; undefined trusts none. */
export function setFrontSecret(value: string | undefined): void {
    secret = value ? Buffer.from(value) : undefined;
}

/** True for 127.0.0.0/8, ::1 and their IPv4-mapped forms. */
export function isLoopbackAddress(address: string | undefined): boolean {
    if (!address) {return false;}
    const plain = address.toLowerCase().startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
    return plain === '::1' || plain.startsWith('127.');
}

/**
 * The address of the client behind `req`: the front's last `X-Forwarded-For`
 * entry when the request came from the front, else the connection's peer.
 */
export function clientAddress(req: http.IncomingMessage): string | undefined {
    const peer = req.socket?.remoteAddress;
    if (!secret || !isLoopbackAddress(peer) || !fromFront(req.headers[FRONT_HEADER], secret)) {return peer;}
    const forwarded = req.headers['x-forwarded-for'];
    const list = Array.isArray(forwarded) ? forwarded.join(',') : forwarded;
    // The front appends its peer, so the last entry is the one it saw; earlier
    // entries are whatever the client claimed.
    const last = list?.split(',').pop()?.trim();
    return last || peer;
}

/**
 * Whether the front made `req` itself: it carries the front's secret and names
 * no client, which every request the front proxies does.
 */
export function sentByFront(req: http.IncomingMessage): boolean {
    return secret !== undefined && isLoopbackAddress(req.socket?.remoteAddress)
        && fromFront(req.headers[FRONT_HEADER], secret) && req.headers['x-forwarded-for'] === undefined;
}

function fromFront(presented: string | string[] | undefined, expected: Buffer): boolean {
    if (typeof presented !== 'string') {return false;}
    const given = Buffer.from(presented);
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}
