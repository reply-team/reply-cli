import {describe, it, expect, beforeEach, afterEach} from 'vitest';
import {spawn} from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import type {AddressInfo} from 'net';

// The built CLI: these tests run real processes, so `npm run build` comes first.
const CLI = path.resolve(__dirname, '..', '..', '..', 'dist', 'index.js');
const PROFILE = 'race';
// Long enough for a second process to start and reach the sign-in server while the first waits.
const HOLD_MS = 2_000;

type Seen = {path: string; user_agent?: string; team_id?: string; body: string};

// A Reply login the sign-in server can sign in, or an API key's user, and the teams it is in.
type Login = {user_id: number; username: string; teams: number[]; api_key?: boolean};
const ANN: Login = {user_id: 7, username: 'ann@example.com', teams: [21893]};
const BOB: Login = {user_id: 8, username: 'bob@example.com', teams: [21894]};

const team_options = (login: Login)=>login.teams.map(t=>({teamId: t, teamName: `Team ${t}`}));

// The team a request acts in, as Reply resolves it before any endpoint runs: the X-TEAM-ID asked
// for when the login is in it, else the login's only team; a refusal lists every team the login is
// in. An API key acts as its own user and ignores the header.
const team_of = (login: Login, header: string | string[] | undefined): number | [number, unknown]=>{
    if (typeof header === 'string' && header && !login.api_key)
    {
        return login.teams.includes(Number(header))
            ? Number(header)
            : [403, {code: 'TEAM_NOT_ACCESSIBLE', title: 'The requested team is not one you can act in', teams: team_options(login)}];
    }
    return login.teams.length === 1 || login.api_key
        ? login.teams[0]
        : [403, {code: 'TEAM_REQUIRED', title: 'Choose a team', teams: team_options(login)}];
};

type Fake_reply = {
    url: string;
    refreshes: number;
    refresh_tokens: Set<string>;
    access_tokens: Set<string>;
    logins: Map<string, Login>;   // access token or API key -> whose it is
    browser_session?: Login;      // who the browser is still signed in as at the sign-in server
    signs_in: Login;              // who the person signs in as on the sign-in form
    team_users_refusal?: [number, unknown];   // the teams read's answer, instead of the teams
    on_team_users?: () => void;
    seen: Seen[];
    revocation_status: number;
    on_revocation?: () => void;
    hold_ms: number;
    release: () => void;
    close: () => Promise<void>;
};

const read_body = (req: http.IncomingMessage): Promise<string>=>new Promise((resolve, reject)=>{
    let body = '';
    req.on('data', chunk=>{ body += chunk; });
    req.on('end', ()=>resolve(body));
    req.on('error', reject);
});

const send_json = (res: http.ServerResponse, status: number, body: unknown): void=>{
    res.writeHead(status, {'Content-Type': 'application/json'});
    res.end(JSON.stringify(body));
};

// One local server for the sign-in server and the API. Its token endpoint hands out one-time
// refresh tokens, as Reply's does, and answers a spent one with invalid_grant. A refresh takes
// effect when it arrives and only its answer waits: the first one is held until a second one
// arrives, the test calls `release`, or `hold_ms` passes. So two processes that refresh at once
// both reach it with the same token, and a process that reads the file meanwhile still finds the
// spent one.
//
// Its revocation endpoint (RFC 7009) answers 200 for a token revoked and for one it doesn't know,
// and accepts only the request the CLI is meant to send: a refresh token named as one, for the
// CLI's client. `revocation_status` set to an error makes it refuse, revoking nothing; set to 307
// it redirects to `/moved`, which would revoke and confirm. `on_revocation` runs as a revocation
// arrives, before it is answered.
//
// Its authorize endpoint acts as Reply's sign-in server does: while the browser still holds a
// session there, it signs that session's login in without showing anything, unless the request
// carries `prompt=login`; then it shows its form, and the person signs in as `signs_in`. It
// accepts only the request the CLI is meant to send, and its code grant only the code it issued,
// once, with the redirect and the PKCE verifier that go with it.
//
// Its API resolves the team of a request as Reply does, before any endpoint runs (`team_of`), and
// `/v3/whoami/team-users` lists the teams of the login it resolved. `team_users_refusal` makes that
// read refuse instead; `on_team_users` runs as it arrives, before it is answered.
const start_fake_reply = async(): Promise<Fake_reply>=>{
    let next = 1;
    let release_first: (() => void) | undefined;
    const codes = new Map<string, {login: Login; redirect_uri: string; challenge: string}>();
    const fake = {
        refreshes: 0,
        refresh_tokens: new Set(['rt-0']),
        access_tokens: new Set<string>(),
        logins: new Map<string, Login>(),
        browser_session: undefined as Login | undefined,
        signs_in: BOB,
        team_users_refusal: undefined as [number, unknown] | undefined,
        on_team_users: undefined as (() => void) | undefined,
        seen: [] as Seen[],
        revocation_status: 200,
        on_revocation: undefined as (() => void) | undefined,
        hold_ms: HOLD_MS,
        release: ()=>release_first?.(),
    };

    const answer_refresh = (form: URLSearchParams): [number, unknown]=>{
        const token = form.get('refresh_token') ?? '';
        if (form.get('grant_type') !== 'refresh_token' || form.get('client_id') !== 'Reply.Cli' || !fake.refresh_tokens.delete(token))
        {
            return [400, {error: 'invalid_grant'}];
        }
        const n = next++;
        fake.refresh_tokens.add(`rt-${n}`);
        fake.access_tokens.add(`at-${n}`);
        return [200, {access_token: `at-${n}`, refresh_token: `rt-${n}`, expires_in: 3600, token_type: 'Bearer'}];
    };

    // [status, Location]: the redirect back to the CLI with a code, or a refusal.
    const answer_authorize = (query: URLSearchParams): [number, string]=>{
        const redirect_uri = query.get('redirect_uri') ?? '';
        const challenge = query.get('code_challenge') ?? '';
        const state = query.get('state') ?? '';
        if (query.get('response_type') !== 'code' || query.get('client_id') !== 'Reply.Cli'
            || query.get('code_challenge_method') !== 'S256' || !challenge || !state
            || !/^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(redirect_uri))
        {
            return [400, ''];
        }
        const login = query.get('prompt') !== 'login' && fake.browser_session ? fake.browser_session : fake.signs_in;
        const code = `code-${next++}`;
        codes.set(code, {login, redirect_uri, challenge});
        return [302, `${redirect_uri}?${new URLSearchParams({code, state})}`];
    };

    const answer_code = (form: URLSearchParams): [number, unknown]=>{
        const code = form.get('code') ?? '';
        const grant = codes.get(code);
        const verifier = form.get('code_verifier') ?? '';
        if (!grant || form.get('client_id') !== 'Reply.Cli' || form.get('redirect_uri') !== grant.redirect_uri
            || crypto.createHash('sha256').update(verifier).digest('base64url') !== grant.challenge)
        {
            return [400, {error: 'invalid_grant'}];
        }
        codes.delete(code);
        const n = next++;
        fake.logins.set(`at-${n}`, grant.login);
        fake.refresh_tokens.add(`rt-${n}`);
        return [200, {access_token: `at-${n}`, refresh_token: `rt-${n}`, expires_in: 3600, token_type: 'Bearer'}];
    };

    const answer_revocation = (form: URLSearchParams, status: number): [number, unknown]=>{
        if (form.get('client_id') !== 'Reply.Cli')
        {
            return [400, {error: 'invalid_client'}];
        }
        if (form.get('token_type_hint') !== 'refresh_token' || !form.get('token'))
        {
            return [400, {error: 'unsupported_token_type'}];
        }
        if (status !== 200)
        {
            return [status, {error: 'server_error'}];
        }
        fake.refresh_tokens.delete(form.get('token') ?? '');
        return [200, {}];
    };

    const server = http.createServer(async(req, res)=>{
        const body = await read_body(req);
        const team_header = req.headers['x-team-id'];
        fake.seen.push({
            path: req.url ?? '', user_agent: req.headers['user-agent'],
            ...(typeof team_header === 'string' ? {team_id: team_header} : {}), body,
        });
        if (req.method === 'GET' && req.url?.startsWith('/connect/authorize?'))
        {
            const [status, location] = answer_authorize(new URL(req.url, 'http://127.0.0.1').searchParams);
            res.writeHead(status, location ? {Location: location} : {});
            res.end();
            return;
        }
        if (req.method === 'POST' && req.url === '/connect/token'
            && new URLSearchParams(body).get('grant_type') === 'authorization_code')
        {
            const [status, answer] = answer_code(new URLSearchParams(body));
            send_json(res, status, answer);
            return;
        }
        if (req.method === 'POST' && req.url === '/connect/token')
        {
            fake.refreshes += 1;
            const [status, answer] = answer_refresh(new URLSearchParams(body));
            if (release_first)
            {
                release_first();
                release_first = undefined;
                await new Promise(r=>setImmediate(r));
            }
            else if (fake.refreshes === 1)
            {
                await new Promise<void>(resolve=>{
                    release_first = resolve;
                    setTimeout(resolve, fake.hold_ms);
                });
                release_first = undefined;
            }
            send_json(res, status, answer);
            return;
        }
        if (req.method === 'POST' && req.url === '/connect/revocation')
        {
            fake.on_revocation?.();
            if (fake.revocation_status === 307)
            {
                res.writeHead(307, {Location: '/moved'});
                res.end();
                return;
            }
            const [status, answer] = answer_revocation(new URLSearchParams(body), fake.revocation_status);
            send_json(res, status, answer);
            return;
        }
        if (req.method === 'POST' && req.url === '/moved')
        {
            const [status, answer] = answer_revocation(new URLSearchParams(body), 200);
            send_json(res, status, answer);
            return;
        }
        if (req.method === 'GET' && req.url === '/v3/whoami')
        {
            const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
            const login = fake.logins.get(token);
            if (login)
            {
                const team = team_of(login, team_header);
                if (Array.isArray(team))
                {
                    send_json(res, ...team);
                    return;
                }
                send_json(res, 200, {userId: login.user_id, username: login.username, teamId: team});
                return;
            }
            if (!fake.access_tokens.has(token))
            {
                send_json(res, 401, {title: 'Unauthorized'});
                return;
            }
            send_json(res, 200, {userId: 7, username: 'ann@example.com', teamId: 3});
            return;
        }
        if (req.method === 'GET' && req.url === '/v3/whoami/team-users')
        {
            fake.on_team_users?.();
            const login = fake.logins.get((req.headers.authorization ?? '').replace(/^Bearer /, ''));
            if (!login)
            {
                send_json(res, 401, {title: 'Unauthorized'});
                return;
            }
            if (fake.team_users_refusal)
            {
                send_json(res, ...fake.team_users_refusal);
                return;
            }
            const team = team_of(login, team_header);
            if (Array.isArray(team))
            {
                send_json(res, ...team);
                return;
            }
            send_json(res, 200, team_options(login).map(t=>({...t, userId: login.user_id})));
            return;
        }
        send_json(res, 404, {title: 'Not found'});
    });
    await new Promise<void>(resolve=>server.listen(0, '127.0.0.1', resolve));
    const {port} = server.address() as AddressInfo;
    return Object.assign(fake, {
        url: `http://127.0.0.1:${port}`,
        close: ()=>new Promise<void>(resolve=>server.close(()=>resolve())),
    });
};

// An address nothing listens on: a port the system handed out, closed again.
const closed_url = async(): Promise<string>=>{
    const server = http.createServer();
    await new Promise<void>(resolve=>server.listen(0, '127.0.0.1', resolve));
    const {port} = server.address() as AddressInfo;
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    return `http://127.0.0.1:${port}`;
};

type Run = {code: number | null; stdout: string; stderr: string};

type Run_opts = {
    on_spawn?: () => void;
    on_stderr?: (so_far: string) => void;   // after each chunk, with everything written so far
    input?: string;                          // stdin's content; without it, stdin is empty
};

const run_cli = (args: string[], env: NodeJS.ProcessEnv, opts: Run_opts = {}): Promise<Run>=>new Promise(resolve=>{
    const child = spawn(process.execPath, [CLI, ...args], {env, stdio: ['pipe', 'pipe', 'pipe']});
    if (opts.on_spawn)
    {
        child.on('spawn', opts.on_spawn);
    }
    child.stdin.end(opts.input);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk=>{ stdout += chunk; });
    child.stderr.on('data', chunk=>{
        stderr += chunk;
        opts.on_stderr?.(stderr);
    });
    child.on('close', code=>resolve({code, stdout, stderr}));
});

const AUTHORIZE_LINK = /^\s+(http:\/\/127\.0\.0\.1:\d+\/connect\/authorize\?\S+)$/m;

// stderr without its colours, which CI and Windows turn on.
const plain = (text: string): string=>text.replace(/\x1b\[[0-9;]*m/g, '');

// One page load with no keep-alive, so the CLI's loopback isn't held open after its answer.
const browse = (url: string): Promise<string | undefined>=>new Promise(resolve=>{
    http.get(url, {agent: false}, res=>{
        res.resume();
        res.on('end', ()=>resolve(res.headers.location));
    }).on('error', ()=>resolve(undefined));
});

// A browser sign-in with the test as the browser: it opens the link the CLI prints and follows
// the sign-in server's redirect back to the CLI's loopback.
const login_in_browser = (args: string[], env: NodeJS.ProcessEnv): Promise<Run>=>{
    let opened = false;
    return run_cli(args, env, {on_stderr: so_far=>{
        const link = AUTHORIZE_LINK.exec(plain(so_far))?.[1];
        if (link && !opened)
        {
            opened = true;
            void browse(link).then(back=>back && browse(back));
        }
    }});
};

const until = async(done: () => boolean, ms = 10_000): Promise<void>=>{
    const end = Date.now() + ms;
    while (!done())
    {
        if (Date.now() > end)
        {
            throw new Error(`still waiting after ${ms} ms`);
        }
        await new Promise(r=>setTimeout(r, 20));
    }
};

// Nothing outside the temp dir: no credential, profile or home from the machine running the test.
const isolated_env = (dir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv=>{
    const env: NodeJS.ProcessEnv = Object.fromEntries(
        Object.entries(process.env).filter(([name])=>!name.startsWith('REPLY_')));
    return Object.assign(env, {
        REPLY_CONFIG_DIR: dir, REPLY_PROFILE: PROFILE, REPLY_NO_UPDATE_CHECK: '1',
        HOME: dir, USERPROFILE: dir, APPDATA: dir, XDG_CONFIG_HOME: dir,
    }, extra);
};

// The isolated env with no browser opener on PATH, so no real browser starts: the CLI's attempt
// to open one fails quietly, and the test is the browser.
const browser_env = (dir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv=>{
    const no_bin = path.join(dir, 'no-bin');
    fs.mkdirSync(no_bin, {recursive: true});
    const env = Object.fromEntries(Object.entries(isolated_env(dir, extra)).filter(([name])=>name.toUpperCase() !== 'PATH'));
    return {...env, PATH: no_bin};
};

const configure = (dir: string, profiles: Record<string, unknown>): void=>{
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({profiles}));
};

const profiles_of = (dir: string): unknown=>JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).profiles;

// What a sign-in said on stderr, besides the lines that hand the link to the browser.
const said = (r: Run): string[]=>plain(r.stderr).split('\n').filter(line=>line.trim() !== ''
    && !line.startsWith('Opening your browser') && !line.startsWith('If it doesn\'t open') && !AUTHORIZE_LINK.test(line));

const oauth_record = (expires_at: number)=>({type: 'oauth', access_token: 'at-0', refresh_token: 'rt-0', expires_at});

// Points the profile at `authority` and stores `record` as its only credential.
const sign_in = (dir: string, authority: string, record: unknown): void=>{
    fs.writeFileSync(path.join(dir, 'config.json'),
        JSON.stringify({profiles: {[PROFILE]: {authority, api_base: authority}}}));
    fs.writeFileSync(path.join(dir, 'credentials.json'), JSON.stringify({[PROFILE]: record}));
};

const stored = (dir: string): unknown=>JSON.parse(fs.readFileSync(path.join(dir, 'credentials.json'), 'utf8'))[PROFILE];

const warnings = (r: Run): string[]=>r.stderr.split('\n').filter(l=>l.includes('may still be valid at Reply'));

describe('reply processes against one sign-in', ()=>{
    let dir: string;
    let fake: Fake_reply;

    beforeEach(async()=>{
        expect(fs.existsSync(CLI), `${CLI} is missing: run \`npm run build\` first`).toBe(true);
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-race-'));
        fake = await start_fake_reply();
    });

    afterEach(async()=>{
        await fake.close();
        fs.rmSync(dir, {recursive: true, force: true});
    });

    // Breaks if the second process spends the one-time refresh token the first already spent, and
    // signs the person out on the refusal: what happens when an app starts several commands at once.
    it('two processes refreshing one expired sign-in together both end signed in, on one refresh', async()=>{
        sign_in(dir, fake.url, oauth_record(Date.now() - 60_000));
        const env = isolated_env(dir);

        const runs = await Promise.all([
            run_cli(['auth', 'whoami', '--json'], env),
            run_cli(['auth', 'whoami', '--json'], env),
        ]);

        expect(runs.map(r=>r.code), runs.map(r=>r.stderr).join('\n')).toEqual([0, 0]);
        for (const r of runs)
        {
            expect(JSON.parse(r.stdout)).toEqual({userId: 7, username: 'ann@example.com', teamId: 3});
        }
        expect(fake.refreshes).toBe(1);
        const record = stored(dir) as {expires_at: number; refresh_token: string};
        expect(record).toMatchObject({type: 'oauth', access_token: 'at-1', refresh_token: 'rt-1'});
        expect(record.expires_at).toBeGreaterThan(Date.now());
        expect(fake.refresh_tokens.has(record.refresh_token)).toBe(true);
        expect(fs.existsSync(path.join(dir, 'credentials.json.lock'))).toBe(false);
    }, 30_000);

    // Breaks if a logout reads the refresh token outside the credentials lock: while another process
    // refreshes, it would revoke the spent token and leave the new one alive at Reply after the person
    // signed out. Breaks too if the revocation doesn't name the token as a refresh token or carry the
    // CLI's client id (the fake refuses it), or goes out under another User-Agent than the token
    // requests.
    it('a logout while another process refreshes ends the refreshed sign-in at Reply', async()=>{
        sign_in(dir, fake.url, oauth_record(Date.now() - 60_000));
        const env = isolated_env(dir, {REPLY_CLIENT: 'some-app/1.2.3'});
        // The refresh's answer waits for the test, not a clock started before the logout spawned: the
        // logout gets HOLD_MS from its own start to read the file while it still holds the spent token.
        fake.hold_ms = 20_000;

        const whoami = run_cli(['auth', 'whoami', '--json'], env);
        await until(()=>fake.refreshes === 1);
        const logout = await run_cli(['auth', 'logout', '--json'], env, {on_spawn: ()=>setTimeout(fake.release, HOLD_MS)});
        const refreshed = await whoami;

        expect([refreshed.code, logout.code], refreshed.stderr + logout.stderr).toEqual([0, 0]);
        expect(JSON.parse(logout.stdout)).toEqual({logged_out: true, revoked: true});
        expect(fake.refresh_tokens.size).toBe(0);
        expect(stored(dir)).toBeUndefined();
        const sign_in_requests = fake.seen.filter(s=>s.path.startsWith('/connect/'));
        expect(sign_in_requests.map(s=>s.path).sort()).toEqual(['/connect/revocation', '/connect/token']);
        expect(new Set(sign_in_requests.map(s=>s.user_agent))).toEqual(new Set([expect.stringMatching(/^some-app\/1\.2\.3 reply-cli\//)]));
    }, 30_000);

    // Breaks if a revocation that fails keeps the local record or fails the command (the person asked
    // to be signed out here), if nothing says the sign-in may live on at Reply, or if a token is
    // printed. Breaks too if a redirect is followed: it would post the refresh token wherever the
    // redirect points, and a page that answers there would count as confirmed.
    it('a logout the sign-in server refuses, redirects, or can\'t be reached for, still signs out here and says so', async()=>{
        const env = isolated_env(dir);

        fake.revocation_status = 503;
        sign_in(dir, fake.url, oauth_record(Date.now() + 3_600_000));
        const refused = await run_cli(['auth', 'logout', '--json'], env);
        expect(refused.code, refused.stderr).toBe(0);
        expect(JSON.parse(refused.stdout)).toEqual({logged_out: true, revoked: false});
        expect(refused.stderr.trim().split('\n')).toEqual(warnings(refused));
        expect(warnings(refused)).toHaveLength(1);
        expect(fake.refresh_tokens.has('rt-0')).toBe(true);
        expect(stored(dir)).toBeUndefined();

        fake.revocation_status = 307;
        sign_in(dir, fake.url, oauth_record(Date.now() + 3_600_000));
        const redirected = await run_cli(['auth', 'logout', '--json'], env);
        expect(redirected.code, redirected.stderr).toBe(0);
        expect(JSON.parse(redirected.stdout)).toEqual({logged_out: true, revoked: false});
        expect(warnings(redirected)).toEqual([expect.stringContaining('HTTP 307')]);
        expect(fake.seen.map(s=>s.path)).not.toContain('/moved');
        expect(fake.refresh_tokens.has('rt-0')).toBe(true);
        expect(stored(dir)).toBeUndefined();

        sign_in(dir, await closed_url(), oauth_record(Date.now() + 3_600_000));
        const unreachable = await run_cli(['auth', 'logout'], env);
        expect(unreachable.code, unreachable.stderr).toBe(0);
        expect(unreachable.stderr).toContain('Logged out.');
        expect(warnings(unreachable)).toHaveLength(1);
        expect(stored(dir)).toBeUndefined();

        for (const r of [refused, redirected, unreachable])
        {
            expect(r.stdout + r.stderr).not.toMatch(/rt-0|at-0/);
        }
    }, 30_000);

    // Breaks if a logout reports the sign-in ended at Reply after the record changed under it while
    // its revocation was out. That happens when it stalls past the lock's stale limit (a suspended
    // machine) and another process takes the lock over and stores a refreshed token: the token
    // revoked is then the spent one, and the new one is still live at Reply.
    it('a logout whose record changed during the revocation says the sign-in may still be valid', async()=>{
        sign_in(dir, fake.url, oauth_record(Date.now() + 3_600_000));
        fake.on_revocation = ()=>{
            // What a process that took the lock over leaves: rt-0 refreshed to rt-1, and rt-1 stored.
            fake.refresh_tokens.delete('rt-0');
            fake.refresh_tokens.add('rt-1');
            sign_in(dir, fake.url, {type: 'oauth', access_token: 'at-1', refresh_token: 'rt-1', expires_at: Date.now() + 3_600_000});
        };

        const logout = await run_cli(['auth', 'logout', '--json'], isolated_env(dir));

        expect(logout.code, logout.stderr).toBe(0);
        expect(JSON.parse(logout.stdout)).toEqual({logged_out: true, revoked: false});
        expect(logout.stderr.trim().split('\n')).toEqual(warnings(logout));
        expect(warnings(logout)).toHaveLength(1);
        expect(fake.refresh_tokens.has('rt-1')).toBe(true);
        expect(stored(dir)).toBeUndefined();
        expect(logout.stdout + logout.stderr).not.toMatch(/rt-[01]|at-[01]/);
    }, 30_000);

    // Breaks if an API key, stored or from --api-key or REPLY_API_KEY, is ever posted to the sign-in
    // server, if a logout with no sign-in to end sends anything or reports a revocation, or if a key
    // in play keeps a stored OAuth sign-in from being ended at Reply.
    it('a logout sends only a stored refresh token, never an API key', async()=>{
        const env = isolated_env(dir, {REPLY_API_KEY: 'env-key'});

        sign_in(dir, fake.url, {type: 'api_key', key: 'stored-key'});
        const api_key_logout = await run_cli(['auth', 'logout', '--json', '--api-key', 'flag-key'], env);
        expect(api_key_logout.code, api_key_logout.stderr).toBe(0);
        expect(JSON.parse(api_key_logout.stdout)).toEqual({logged_out: true});
        expect(stored(dir)).toBeUndefined();

        const nothing_stored = await run_cli(['auth', 'logout', '--json'], env);
        expect(nothing_stored.code, nothing_stored.stderr).toBe(0);
        expect(JSON.parse(nothing_stored.stdout)).toEqual({logged_out: false});
        expect(fake.seen).toEqual([]);

        sign_in(dir, fake.url, oauth_record(Date.now() + 3_600_000));
        const oauth_logout = await run_cli(['auth', 'logout', '--json', '--api-key', 'flag-key'], env);
        expect(oauth_logout.code, oauth_logout.stderr).toBe(0);
        expect(JSON.parse(oauth_logout.stdout)).toEqual({logged_out: true, revoked: true});
        expect(fake.refresh_tokens.has('rt-0')).toBe(false);
        expect(stored(dir)).toBeUndefined();
        expect(fake.seen.map(s=>s.path)).toEqual(['/connect/revocation']);
        expect(fake.seen[0].body).not.toMatch(/stored-key|env-key|flag-key/);
    }, 30_000);
});

describe('reply auth login against the sign-in server', ()=>{
    let dir: string;
    let fake: Fake_reply;

    beforeEach(async()=>{
        expect(fs.existsSync(CLI), `${CLI} is missing: run \`npm run build\` first`).toBe(true);
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-login-'));
        fake = await start_fake_reply();
    });

    afterEach(async()=>{
        await fake.close();
        fs.rmSync(dir, {recursive: true, force: true});
    });

    // Breaks if the sign-in link stops asking for the sign-in server's form (prompt=login): a browser
    // still signed in there as one login then signs a profile meant for another in as the first,
    // without showing anything.
    it('a browser sign-in asks who signs in, though the browser is still signed in as someone else', async()=>{
        configure(dir, {[PROFILE]: {authority: fake.url, api_base: fake.url}});
        fake.browser_session = ANN;
        fake.signs_in = BOB;

        const login = await login_in_browser(['auth', 'login', '--json'], browser_env(dir));

        expect(login.code, login.stderr).toBe(0);
        const asked = fake.seen.filter(s=>s.path.startsWith('/connect/authorize?'));
        expect(asked).not.toHaveLength(0);
        expect(asked.map(s=>new URL(s.path, fake.url).searchParams.get('prompt'))).toEqual(asked.map(()=>'login'));
        expect(JSON.parse(login.stdout)).toEqual({
            logged_in: true, method: 'oauth', profile: PROFILE, user: {id: 8, username: 'bob@example.com', team_id: 21894},
        });
        expect(fake.logins.get((stored(dir) as {access_token: string}).access_token)).toBe(BOB);
        expect(login.stdout + login.stderr).not.toMatch(/[ar]t-\d/);
    }, 30_000);

    const backend = ()=>({authority: fake.url, api_base: fake.url});
    const stored_login = (): Login | undefined=>fake.logins.get((stored(dir) as {access_token: string}).access_token);

    // Breaks if a new sign-in keeps a team pin its login is not in: every request of the profile is
    // then refused (TEAM_NOT_ACCESSIBLE) until someone clears the pin by hand. Breaks too if the clear
    // takes anything else of the profile with it, goes unsaid, or prints a token or a key, for a
    // browser sign-in or for an API key stored with --with-token.
    it('a sign-in whose login is not in the profile\'s pinned team clears the pin, and says so', async()=>{
        configure(dir, {[PROFILE]: {...backend(), team_id: 21893}});
        const browser = await login_in_browser(['auth', 'login', '--json'], browser_env(dir));

        expect(browser.code, browser.stderr).toBe(0);
        expect(profiles_of(dir)).toEqual({[PROFILE]: backend()});
        expect(JSON.parse(browser.stdout)).toEqual({
            logged_in: true, method: 'oauth', profile: PROFILE,
            user: {id: 8, username: 'bob@example.com', team_id: 21894}, cleared_team_id: 21893,
        });
        expect(said(browser)).toEqual([expect.stringContaining('21893')]);
        expect(stored_login()).toBe(BOB);

        configure(dir, {[PROFILE]: {...backend(), team_id: 21893}});
        fake.logins.set('key-bob', {...BOB, api_key: true});
        const with_token = await run_cli(['auth', 'login', '--with-token', '--json'], isolated_env(dir), {input: 'key-bob\n'});

        expect(with_token.code, with_token.stderr).toBe(0);
        expect(profiles_of(dir)).toEqual({[PROFILE]: backend()});
        expect(JSON.parse(with_token.stdout)).toEqual({
            logged_in: true, method: 'api_key', profile: PROFILE,
            user: {id: 8, username: 'bob@example.com', team_id: 21894}, cleared_team_id: 21893,
        });
        expect(said(with_token)).toEqual([expect.stringContaining('21893')]);
        expect(stored(dir)).toMatchObject({type: 'api_key', key: 'key-bob'});

        for (const r of [browser, with_token])
        {
            expect(r.stdout + r.stderr).not.toMatch(/[ar]t-\d|key-bob/);
        }
    }, 30_000);

    // Breaks if a pin the new login is in is cleared or remarked on: every sign-in would undo, or
    // question, a team someone chose.
    it('a pinned team the new login is in stays, and nothing is said of it', async()=>{
        configure(dir, {[PROFILE]: {...backend(), team_id: 21895}});
        fake.signs_in = {...BOB, teams: [21894, 21895]};

        const login = await login_in_browser(['auth', 'login', '--json'], browser_env(dir));

        expect(login.code, login.stderr).toBe(0);
        expect(profiles_of(dir)).toEqual({[PROFILE]: {...backend(), team_id: 21895}});
        expect(JSON.parse(login.stdout)).toEqual({
            logged_in: true, method: 'oauth', profile: PROFILE, user: {id: 8, username: 'bob@example.com', team_id: 21895},
        });
        expect(said(login)).toEqual([]);
    }, 30_000);

    // Breaks if a sign-in clears or sends another profile's pin: a pin belongs to the profile it was
    // set on, and `default`'s is no exception.
    it('a sign-in leaves another profile\'s pin alone, and does not send it', async()=>{
        configure(dir, {default: {team_id: 21893}, [PROFILE]: backend()});

        const login = await login_in_browser(['auth', 'login', '--json'], browser_env(dir));

        expect(login.code, login.stderr).toBe(0);
        expect(profiles_of(dir)).toEqual({default: {team_id: 21893}, [PROFILE]: backend()});
        expect(JSON.parse(login.stdout)).toEqual({
            logged_in: true, method: 'oauth', profile: PROFILE, user: {id: 8, username: 'bob@example.com', team_id: 21894},
        });
        expect(said(login)).toEqual([]);
        const api_requests = fake.seen.filter(s=>s.path.startsWith('/v3/'));
        expect(api_requests).not.toHaveLength(0);
        expect(api_requests.map(s=>s.team_id)).toEqual(api_requests.map(()=>undefined));
    }, 30_000);

    // Breaks if a sign-in is lost, or its pin cleared, because the teams could not be read: the
    // sign-in is stored before the read, and a pin nobody could judge stays. Breaks too if that goes
    // unsaid, or if the line gives a detail in place of the reason.
    it('a sign-in whose teams cannot be read keeps the sign-in and the pin, and says the pin was not checked', async()=>{
        configure(dir, {[PROFILE]: {...backend(), team_id: 21893}});
        fake.team_users_refusal = [403, {code: 'forbidden', title: 'Forbidden'}];

        const login = await login_in_browser(['auth', 'login', '--json'], browser_env(dir));

        expect(login.code, login.stderr).toBe(0);
        expect(stored_login()).toBe(BOB);
        expect(profiles_of(dir)).toEqual({[PROFILE]: {...backend(), team_id: 21893}});
        expect(JSON.parse(login.stdout)).toEqual({logged_in: true, method: 'oauth', profile: PROFILE});
        expect(said(login).filter(line=>line.includes('21893'))).toEqual([`⚠ Could not check team 21893, pinned on profile `
            + `'${PROFILE}', against this sign-in's teams (Could not list your teams: HTTP 403: forbidden), so the pin is kept.`]);
    }, 30_000);

    // Breaks if a team given to the login itself, by --team-id or REPLY_TEAM_ID, is taken for the
    // profile's pin: it is never stored, so it is neither cleared nor written, and the pin checked is
    // still the stored one.
    it('a team given to the login itself is not the profile\'s pin, and is neither cleared nor stored', async()=>{
        const given: Array<[string[], NodeJS.ProcessEnv]> = [[['--team-id', '999'], {}], [[], {REPLY_TEAM_ID: '999'}]];
        for (const [args, extra] of given)
        {
            configure(dir, {[PROFILE]: {...backend(), team_id: 21894}});

            const login = await login_in_browser(['auth', 'login', '--json', ...args], browser_env(dir, extra));

            expect(login.code, login.stderr).toBe(0);
            expect(profiles_of(dir)).toEqual({[PROFILE]: {...backend(), team_id: 21894}});
            expect(JSON.parse(login.stdout)).not.toHaveProperty('cleared_team_id');
            expect(said(login).filter(line=>/999|21894/.test(line))).toEqual([]);
        }
    }, 30_000);

    // Breaks if the check clears a pin after another sign-in replaced the one whose teams it read:
    // the pin would be judged by credentials no longer stored. The record is read again, under the
    // credentials lock, before anything is cleared. Breaks too if the line says the pin could not be
    // checked: the teams were read, and the pin was not one of them.
    it('a pin is left alone when the stored sign-in changes while its teams are read', async()=>{
        configure(dir, {[PROFILE]: {...backend(), team_id: 21893}});
        fake.on_team_users = ()=>{
            // What a sign-in as ann, stored meanwhile by another process, leaves.
            fake.logins.set('at-ann', ANN);
            fs.writeFileSync(path.join(dir, 'credentials.json'), JSON.stringify({
                [PROFILE]: {type: 'oauth', access_token: 'at-ann', refresh_token: 'rt-ann', expires_at: Date.now() + 3_600_000},
            }));
        };

        const login = await login_in_browser(['auth', 'login', '--json'], browser_env(dir));

        expect(login.code, login.stderr).toBe(0);
        expect(profiles_of(dir)).toEqual({[PROFILE]: {...backend(), team_id: 21893}});
        expect(JSON.parse(login.stdout)).not.toHaveProperty('cleared_team_id');
        expect(said(login).filter(line=>line.includes('21893'))).toEqual([`⚠ Team 21893, pinned on profile '${PROFILE}', `
            + 'is not in this sign-in\'s teams, but was not cleared (the stored sign-in or the pin changed meanwhile).']);
        expect(fs.existsSync(path.join(dir, 'credentials.json.lock'))).toBe(false);
    }, 30_000);
});
