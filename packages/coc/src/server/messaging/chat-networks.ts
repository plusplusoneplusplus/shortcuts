/** The networks one account of which can be connected to the Messages view: how each signs in and what it can do. */

import type { AccountNetwork } from '@plusplusoneplusplus/coc-api';
import {
    MessagingError, MessagingSession, TelegramSignIn, type MessageStore, type MessagingSessionEvent, type SessionNotifyPolicy, type TelegramSignInStep,
} from '@plusplusoneplusplus/coc-native';
import { APIError } from '../errors';

/** What the person chose in CoC. */
export interface SessionChoices {
    notify: SessionNotifyPolicy;
    muted: string[];
    unmuted: string[];
}

/** What a sign-in waits for from the person; Telegram's own hint for the password is theirs. */
export type SignInQuestion = { ask: 'code'; sentTo: 'app' | 'sms' | 'call' | 'email' } | { ask: 'password'; hint: string };

/** One sign-in. Fields come from the network's Admin page. */
export interface AccountSignIn {
    /** Answers the secret to keep, or what to ask next. */
    next(fields: Record<string, string>): Promise<{ secret: string } | SignInQuestion>;
    close(): void;
}

export interface AccountNetworkRules {
    id: AccountNetwork;
    /** Replies form threads, which belong to their first message; elsewhere a reply quotes its message. */
    threads: boolean;
    /** The account is in a workspace with channels. */
    channels: boolean;
    /** Others can see the account typing. */
    typing: boolean;
    /** The network keeps a list of sign-ins, which disconnecting takes CoC off. */
    signsOut: boolean;
    /** Shown when the network refuses the kept secret at a connect. */
    refused: string;
    signIn(): AccountSignIn;
    connect(store: MessageStore, secret: string, choices: SessionChoices, onEvent: (event: MessagingSessionEvent) => void): Promise<MessagingSession>;
}

/** The named fields, each there; a request with any other field is refused. */
function fieldsOf(fields: Record<string, string>, names: string[], missing: string): string[] {
    const values = names.map(name => fields[name]?.trim() ?? '');
    if (Object.keys(fields).some(name => !names.includes(name)) || values.includes('')) {throw new APIError(400, missing);}
    return values;
}

export function slackNetwork(baseUrl?: string): AccountNetworkRules {
    return {
        id: 'slack', threads: true, channels: true, typing: false, signsOut: false,
        refused: 'Slack refused these tokens. Copy both again from your Slack app.',
        signIn: () => ({
            async next(fields) {
                const [token, appToken] = fieldsOf(fields, ['token', 'appToken'], 'Provide a user token and an app-level token');
                if (!/^xoxp-\S+$/.test(token)) {throw new APIError(400, 'The user token starts with xoxp-');}
                if (!/^xapp-\S+$/.test(appToken)) {throw new APIError(400, 'The app-level token starts with xapp-');}
                return { secret: JSON.stringify({ token, appToken }) };
            },
            close: () => undefined,
        }),
        connect(store, secret, { notify, muted }, onEvent) {
            const { token, appToken } = JSON.parse(secret) as { token: string; appToken: string };
            return MessagingSession.connectSlack(store, { token, appToken, baseUrl, notify, muted }, onEvent);
        },
    };
}

/** How the account's list of devices names CoC. */
const TELEGRAM_DEVICE = { name: 'CoC', appVersion: '1' };

export function telegramNetwork(mockAddress?: string): AccountNetworkRules {
    return {
        id: 'telegram', threads: false, channels: false, typing: true, signsOut: true,
        refused: 'Telegram did not accept this sign-in. Start again.',
        signIn: () => telegramSignIn(mockAddress),
        connect: (store, session, choices, onEvent) => MessagingSession.connectTelegram(store, { session, device: TELEGRAM_DEVICE, ...choices }, onEvent),
    };
}

/** The phone number, then the code Telegram sends, then the password of an account that has one. */
function telegramSignIn(mockAddress?: string): AccountSignIn {
    let signIn: TelegramSignIn | undefined;
    let ask: 'phone' | 'code' | 'password' = 'phone';
    const after = (step: TelegramSignInStep): { secret: string } | SignInQuestion => {
        if (step.session) {return { secret: step.session };}
        ask = 'password';
        return { ask, hint: step.passwordHint ?? '' };
    };
    return {
        async next(fields) {
            if (ask === 'phone' || !signIn) {
                const [apiId, apiHash, phone] = fieldsOf(fields, ['apiId', 'apiHash', 'phone'], 'Provide the API ID, the API hash and your phone number');
                const id = Number(apiId);
                if (!Number.isInteger(id) || id < 1 || id > 0x7fffffff) {throw new APIError(400, 'The API ID is a number');}
                if (!/^\+[\d\s()-]+$/.test(phone)) {throw new APIError(400, 'Write the phone number with its country code, such as +44');}
                signIn = await TelegramSignIn.start({ apiId: id, apiHash, phone: phone.replace(/[^+\d]/g, ''), device: TELEGRAM_DEVICE, mockAddress })
                    .catch(error => { throw signInError(error, { Invalid: 'Telegram does not know this phone number', Configuration: 'Telegram refused the API ID or API hash. Copy both again.' }); });
                ask = 'code';
                return { ask, sentTo: signIn.codeSent };
            }
            if (ask === 'code') {
                const [code] = fieldsOf(fields, ['code'], 'Enter the code from Telegram');
                return after(await signIn.code(code).catch(error => {
                    throw signInError(error, {
                        Invalid: 'This code is not right', Timeout: 'This code has expired. Start again.', NotFound: 'This phone number has no Telegram account',
                    });
                }));
            }
            // Spaces can be part of a password.
            const { password, ...rest } = fields;
            if (!password || Object.keys(rest).length > 0) {throw new APIError(400, 'Enter your Telegram password');}
            return after(await signIn.password(password).catch(error => { throw signInError(error, { Invalid: 'This password is not right' }); }));
        },
        close: () => signIn?.close(),
    };
}

/** Why Telegram refused a step, in the step's own words; anything else stays as it is. */
function signInError(error: unknown, words: Partial<Record<MessagingError['code'], string>>): unknown {
    if (!(error instanceof MessagingError)) {return error;}
    if (error.code === 'RateLimited') {
        const minutes = Math.max(1, Math.ceil((error.retryAfterMs ?? 0) / 60_000));
        return new APIError(429, `Telegram limits how often you can sign in. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`);
    }
    if (error.code === 'Unsupported') {return new APIError(400, 'CoC can\'t complete this kind of sign-in');}
    const message = words[error.code];
    return message ? new APIError(400, message) : error;
}
