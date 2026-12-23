/**
 * ACP turns run in `coc-server`, the Rust front, for this Node server
 * (`COC_TURN_OWNER_ACP=server`, see `turn-owner.ts`): {@link RemoteAcpTurn}
 * stands where `AcpTurn` (`acp.ts`) stands, with the same outputs in the same
 * order, and {@link probeRemoteAcpAgent} where `probeAcpAgent` does. The
 * operations are `store/acp_turns/*` on the internal channel
 * (`rust/server/src/acp_turns.rs`).
 *
 * No fallback: when coc-server cannot be reached, or does not run ACP turns,
 * the turn ends with an `error` that says so; it never runs in Node.
 */

import { randomUUID } from 'crypto';
import {
    definedEnv,
    type AcpAgentLaunch,
    type AcpAttachment,
    type AcpPermissionVerdict,
    type AcpTurnHandle,
    type AcpTurnOptions,
    type AcpTurnOutput,
} from './acp';
import { internalChannel, type InternalChannelClient } from './internal-channel';

const AREA = 'acp_turns';
/** On top of a probe's own time limit, which coc-server keeps. */
const PROBE_GRACE_MS = 10_000;

/** A channel failure, named as one: `what` could not run in coc-server. */
export class AcpChannelError extends Error {
    constructor(error: unknown, what = 'ACP turn') {
        super(`${what} could not run in coc-server (COC_TURN_OWNER_ACP=server): ${error instanceof Error ? error.message : String(error)}`);
        this.name = 'AcpChannelError';
    }
}

/** The launch with what the agent would inherit from this process spelled out. */
export function remoteLaunch(agent: AcpAgentLaunch): AcpAgentLaunch {
    return { ...agent, cwd: agent.cwd ?? process.cwd(), env: agent.env ?? definedEnv(process.env) };
}

/** Lone surrogates cannot cross as JSON the native parser accepts; the addon replaces them too. */
function wellFormed(text: string): string {
    return (text as string & { toWellFormed(): string }).toWellFormed();
}

/** One turn whose agent runs in coc-server. */
export class RemoteAcpTurn implements AcpTurnHandle {
    readonly #id = `acp-${randomUUID()}`;
    readonly #channel: InternalChannelClient;
    readonly #onOutput: (output: AcpTurnOutput) => void;
    readonly #stream = new AbortController();
    /** Set once the turn's last output went to the caller. */
    #over = false;
    /** The calls on the turn, in order; the first waits until coc-server knows the turn. */
    #calls: Promise<unknown>;
    #started!: () => void;

    constructor(options: AcpTurnOptions, onOutput: (output: AcpTurnOutput) => void, channel: () => InternalChannelClient = internalChannel) {
        this.#channel = channel();
        this.#onOutput = onOutput;
        this.#calls = new Promise<void>(resolve => { this.#started = resolve; });
        this.#channel.stream(AREA, 'open', {
            ...options,
            turn: this.#id,
            agent: remoteLaunch(options.agent),
            ...(options.systemText === undefined ? {} : { systemText: wellFormed(options.systemText) }),
        }, line => this.#line(line as AcpTurnOutput), this.#stream.signal).then(
            () => this.#fail(new Error('coc-server ended the turn without an outcome')),
            error => this.#fail(error),
        );
    }

    public prompt(text: string, attachments: AcpAttachment[] = []): void {
        this.#call('prompt', { text: wellFormed(text), attachments });
    }

    public answer(ask: number, verdict: AcpPermissionVerdict | undefined): void {
        this.#call('answer', {
            ask,
            approved: verdict?.approved ?? false,
            lasting: verdict?.lasting ?? false,
            cancel: verdict === undefined,
        });
    }

    public cancel(): void {
        this.#call('cancel');
    }

    public dispose(): void {
        this.#call('dispose');
    }

    #line(output: AcpTurnOutput): void {
        if (output.kind === 'started') {
            this.#started();
            return;
        }
        if (output.kind === 'ping' || this.#over) {return;}
        if (output.kind === 'ended' || output.kind === 'error') {this.#finish();}
        this.#onOutput(output);
    }

    #finish(): void {
        this.#over = true;
        this.#started();
    }

    /** The turn cannot go on: closing the stream makes coc-server kill the agent. */
    #fail(error: unknown): void {
        if (this.#over) {return;}
        this.#finish();
        this.#stream.abort();
        this.#onOutput({ kind: 'error', message: new AcpChannelError(error).message });
    }

    #call(op: string, body: Record<string, unknown> = {}): void {
        if (this.#over) {return;}
        this.#calls = this.#calls.then(async () => {
            if (this.#over) {return;}
            // `false`: the turn is over in coc-server; its last output is on the way.
            await this.#channel.call(AREA, op, { turn: this.#id, ...body });
        }).catch(error => this.#fail(error));
    }
}

/** `probeAcpAgent` in coc-server: rejects with why the agent can't be used. */
export async function probeRemoteAcpAgent(
    agent: AcpAgentLaunch,
    timeoutMs: number,
    channel: () => InternalChannelClient = internalChannel,
): Promise<void> {
    const answer = await channel().call<{ error?: string }>(
        AREA, 'probe', { agent: remoteLaunch(agent), timeoutMs }, timeoutMs + PROBE_GRACE_MS,
    ).catch(error => { throw new AcpChannelError(error); });
    if (answer.error !== undefined) {throw new Error(answer.error);}
}
