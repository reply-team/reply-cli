import {resolve_my_teams, type Team} from '../teams';
import {read_team_id, unset_profile_field} from '../profile';
import {TOKEN_TIMEOUT_MS} from './token';
import type {Cli_context} from '../context';
import type {Credential_record} from '../credentials/types';

// What a sign-in did with its profile's own team pin. Never a token or a key.
type Pin_check =
    | {state: 'none'}
    | {state: 'kept' | 'cleared'; team_id: number}
    | {state: 'unchecked' | 'not_cleared'; team_id: number; reason: string};

const TEAMS_TIMEOUT_MS = TOKEN_TIMEOUT_MS;

// The error's own words, then its detail (a status and code, or a file) where it has one.
const reason_of = (e: unknown): string=>{
    const err = e as {title?: unknown; detail?: unknown; message?: unknown} | undefined;
    const words = String(err?.title ?? err?.message ?? e).replace(/\.$/, '');
    return typeof err?.detail === 'string' && err.detail ? `${words}: ${err.detail}` : words;
};

// Run after a sign-in is stored: clears the profile's own team pin when it isn't one of the new
// credentials' teams, read as `team list` reads them. A pin is never inherited, so no other
// profile's pin is looked at. The teams are read outside the credentials lock; the pin is cleared
// under it, and only while the stored record is still this sign-in and the pin still the one
// judged, so a sign-in another process stored meanwhile is never judged by this one's teams. A pin
// that can't be judged stays.
const check_team_pin = async(p: {
    ctx: Cli_context;
    token: string;                                         // the new credentials
    headers: Record<string, string>;                       // as `team list` would send them
    still_stored: (record: Credential_record) => boolean;  // the stored record is this sign-in
    timeout_ms?: number;
}): Promise<Pin_check>=>{
    const team_id = p.ctx.team_id;
    if (team_id === undefined)
    {
        return {state: 'none'};
    }
    const timeout_ms = p.timeout_ms ?? TEAMS_TIMEOUT_MS;
    const signal = AbortSignal.timeout(timeout_ms);
    let teams: Team[];
    try {
        teams = await resolve_my_teams({api_base: p.ctx.api_base, token: p.token, headers: p.headers, signal});
    } catch (e) {
        return {state: 'unchecked', team_id, reason: signal.aborted ? `no answer within ${timeout_ms / 1000} s` : reason_of(e)};
    }
    if (!teams.length)
    {
        return {state: 'unchecked', team_id, reason: 'Reply listed no teams for it'};
    }
    if (teams.some(t=>t.team_id === team_id))
    {
        return {state: 'kept', team_id};
    }
    try {
        const cleared = await p.ctx.store.with_lock(async()=>{
            const record = await p.ctx.store.get(p.ctx.key);
            return record !== undefined && p.still_stored(record)
                && unset_profile_field(p.ctx.profile, 'team_id', process.env, v=>read_team_id(v) === team_id).changed;
        });
        return cleared
            ? {state: 'cleared', team_id}
            : {state: 'not_cleared', team_id, reason: 'the stored sign-in or the pin changed meanwhile'};
    } catch (e) {
        return {state: 'not_cleared', team_id, reason: reason_of(e)};
    }
};

export {check_team_pin};
export type {Pin_check};
