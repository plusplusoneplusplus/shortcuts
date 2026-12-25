/**
 * Every switch that gives a part of the server to coc-server, as the
 * environment spells it. Read from the code that defines the switches, so a new
 * one is tested with everything else on from its first day.
 */
import * as fs from 'fs';
import * as path from 'path';
import { STORE_IDS } from '@plusplusoneplusplus/coc-native';

const RUST = path.resolve(__dirname, '../../../coc-native/rust');

/** `ChatService` as the environment spells it. */
const snake = (name: string): string => name.replace(/(?<!^)(?=[A-Z])/g, '_').toUpperCase();

/** The Connect services coc-server has handlers for, e.g. `CHAT_SERVICE`. */
function servedServices(): string[] {
    const dir = path.join(RUST, 'server/src/services');
    return fs.readdirSync(dir).filter(file => file.endsWith('.rs'))
        .map(file => /pub const SERVICE: &str = "(\w+)Service"/.exec(fs.readFileSync(path.join(dir, file), 'utf-8'))?.[1])
        .filter((name): name is string => name !== undefined)
        .map(name => `${snake(name)}_SERVICE`);
}

/** The providers whose turns have a switch, e.g. `CODEX`. */
function turnProviders(): string[] {
    const source = fs.readFileSync(path.join(RUST, 'base/src/turn_owner.rs'), 'utf-8');
    return [...source.matchAll(/TurnProvider::\w+ => "(\w+)"/g)].map(match => match[1].toUpperCase());
}

/** Every provider's chat turns at Node, where a test reaches its mock AI. */
export function turnsInNode(): Record<string, string> {
    return Object.fromEntries(turnProviders().map(provider => [`COC_TURN_OWNER_${provider}`, 'node']));
}

/** All stores and services at coc-server, and with `turns` the chat turns of every provider too. */
export function everythingInRust(turns = true): Record<string, string> {
    return Object.fromEntries([
        ...STORE_IDS.map(id => `COC_STORE_OWNER_${id.toUpperCase()}`),
        ...servedServices().map(service => `COC_SERVICE_OWNER_${service}`),
        ...(turns ? turnProviders().map(provider => `COC_TURN_OWNER_${provider}`) : []),
    ].map(name => [name, 'server']));
}

/** The switches that are on without being set (`rust/server/src/owner_defaults.rs`). */
export function defaultsInRust(): Record<string, string> {
    const source = fs.readFileSync(path.join(RUST, 'server/src/owner_defaults.rs'), 'utf-8');
    const named = (list: string, name: RegExp) => [...new RegExp(`^const ${list}: [^=]*= &\\[([^\\]]*)\\]`, 'm').exec(source)![1].matchAll(name)].map(match => snake(match[1]));
    const stores = named('STORES', /\bStoreId::(\w+)/g).map(id => `STORE_OWNER_${id}`);
    const services = named('SERVICES', /"(\w+)"/g).map(service => `SERVICE_OWNER_${service}`);
    const turns = named('TURNS', /\bTurnProvider::(\w+)/g).map(provider => `TURN_OWNER_${provider}`);
    return Object.fromEntries([...stores, ...services, ...turns].map(name => [`COC_${name}`, 'server']));
}

/** What the parts need that only coc-server has: it refuses to start with one of these at Node. */
const NEEDED = ['SQLITE', 'SETTINGS', 'QUEUE', 'CHAT_TIMERS', 'AGENT_CATALOG', 'SANDBOXES', 'REMOTE_SERVERS', 'PEER_CHANNEL'].map(store => `COC_STORE_OWNER_${store}`);

/** Those defaults, all at Node that can be: for a coc-server that must own only what a test names. */
export function defaultsInNode(): Record<string, string> {
    const listed = (file: string, item: RegExp) => [...(/ONLY_IN_SERVER: &\[[&\w]+\] =\s*&\[([^\]]*)\]/
        .exec(fs.readFileSync(path.join(RUST, 'base/src', file), 'utf-8')))![1].matchAll(item)].map(match => snake(match[1]));
    const inServer = [
        ...NEEDED,
        ...listed('store_owner.rs', /\bStoreId::(\w+)/g).map(name => `COC_STORE_OWNER_${name}`),
        ...listed('service_owner.rs', /"(\w+)"/g).map(name => `COC_SERVICE_OWNER_${name}`),
    ];
    return Object.fromEntries(Object.keys(defaultsInRust()).filter(name => !inServer.includes(name)).map(name => [name, 'node']));
}
