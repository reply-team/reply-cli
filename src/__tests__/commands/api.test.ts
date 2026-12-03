import {describe, it, expect, beforeEach, afterEach, vi} from 'vitest';
import {spawn} from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import type {AddressInfo} from 'net';

const mock_fetch = vi.fn();
vi.stubGlobal('fetch', mock_fetch);

import {handle_api, read_body_arg, assert_api_path, content_type_of} from '../../commands/api';
import {UsageError, Unknown_outcome_error} from '../../utils/errors';
import type {Cli_context} from '../../context';
import type {CredentialStore, Api_key_record} from '../../credentials/types';

const res = (data: unknown, status = 200)=>
    new Response(JSON.stringify(data), {status, headers: {'Content-Type': 'application/json'}});

const api_key_record: Api_key_record = {type: 'api_key', key: 'k', user: {id: 1}};
const fake_store = (): CredentialStore=>({
    get: async()=>api_key_record, set: async()=>{}, remove: async()=>true, keys: async()=>['dev'],
});
const ctx = (): Cli_context=>({
    profile: 'dev', authority: 'https://auth', api_base: 'https://api', key: 'dev',
    store: fake_store(), refresh: async(r)=>r,
});

const capture = async(fn: () => Promise<void>): Promise<{out: string; err: string}>=>{
    const out: string[] = [];
    const err: string[] = [];
    const log = console.log;
    const error = console.error;
    const write = process.stdout.write;
    console.log = (...a: unknown[])=>{ out.push(a.join(' ')); };
    console.error = (...a: unknown[])=>{ err.push(a.join(' ')); };
    process.stdout.write = ((c: unknown): boolean=>{ out.push(String(c)); return true; }) as typeof process.stdout.write;
    try { await fn(); } finally { console.log = log; console.error = error; process.stdout.write = write; }
    return {out: out.join('\n').trim(), err: err.join('\n').trim()};
};

const method_of = ()=>mock_fetch.mock.calls[0][1].method as string;

let dir: string;
beforeEach(()=>{
    vi.clearAllMocks();
    process.exitCode = 0;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-api-'));
});
afterEach(()=>{
    process.exitCode = 0;
    fs.rmSync(dir, {recursive: true, force: true});
});

describe('handle_api', ()=>{
    it('GETs by default and builds the URL as base + path literally', async()=>{
        mock_fetch.mockResolvedValue(res({ok: true}, 200));
        const {out} = await capture(()=>handle_api('/v3/whoami', {}, ctx(), {}));
        expect(method_of()).toBe('GET');
        expect(mock_fetch.mock.calls[0][0]).toBe('https://api/v3/whoami');
        expect(JSON.parse(out)).toEqual({code: 200, data: {ok: true}});
    });

    it('POSTs when a --body is given and sends it', async()=>{
        mock_fetch.mockResolvedValue(res({id: 1}, 201));
        await capture(()=>handle_api('/x', {body: '{"a":1}'}, ctx(), {}));
        expect(method_of()).toBe('POST');
        expect(mock_fetch.mock.calls[0][1].body).toBe('{"a":1}');
    });

    it('honors an explicit --method override', async()=>{
        mock_fetch.mockResolvedValue(res({}, 200));
        await capture(()=>handle_api('/x/9', {method: 'delete'}, ctx(), {}));
        expect(method_of()).toBe('DELETE');
    });

    it('rejects an invalid JSON body', async()=>{
        await expect(handle_api('/x', {body: '{bad'}, ctx(), {})).rejects.toThrow(UsageError);
    });

    // Git Bash / MSYS on Windows rewrites `/v3/whoami` into a Windows path before
    // the CLI starts. Left alone it produced https://api.reply.io/C:/Program
    // Files/Git/v3/whoami, a 404 that reads exactly like a missing endpoint — one
    // agent concluded a working feature was disabled on the account and said so.
    it('refuses a shell-mangled path without spending a request', async()=>{
        await expect(handle_api('C:/Program Files/Git/v3/whoami', {}, ctx(), {}))
            .rejects.toThrow(UsageError);
        expect(mock_fetch).not.toHaveBeenCalled();
    });

    it('rejects a disallowed method', async()=>{
        await expect(handle_api('/x', {method: 'FROB'}, ctx(), {})).rejects.toThrow(UsageError);
    });

    it('prints {code,data} and sets exit 1 on a non-2xx', async()=>{
        mock_fetch.mockResolvedValue(res({code: 'contact.notFound'}, 404));
        const {out} = await capture(()=>handle_api('/x', {}, ctx(), {}));
        expect(JSON.parse(out).code).toBe(404);
        expect(process.exitCode).toBe(1);
    });

    it('--verbose prints a redacted req/resp trace to stderr (stdout stays {code,data})', async()=>{
        mock_fetch.mockResolvedValue(res({ok: true}, 200));
        const secret_store: CredentialStore = {
            get: async()=>({type: 'api_key', key: 'SEKRET-TOKEN', user: {id: 1}}),
            set: async()=>{}, remove: async()=>true, keys: async()=>['dev'],
        };
        const c: Cli_context = {
            profile: 'dev', authority: 'https://auth', api_base: 'https://api', key: 'dev',
            store: secret_store, refresh: async(r)=>r,
        };
        const {out, err} = await capture(()=>handle_api('/v3/whoami', {}, c, {verbose: true}));
        expect(err).toContain('> GET https://api/v3/whoami');
        expect(err).toMatch(/> Authorization: Bearer •+/);
        expect(err).toContain('< 200');
        expect(err).not.toContain('SEKRET-TOKEN');
        expect(JSON.parse(out).code).toBe(200);
    });

    it('prints team-conflict guidance to stderr on TEAM_REQUIRED', async()=>{
        mock_fetch.mockResolvedValue(res({code: 'TEAM_REQUIRED', teams: [{teamId: 1045, teamName: 'Acme'}]}, 403));
        const {out, err} = await capture(()=>handle_api('/contacts', {}, ctx(), {}));
        expect(JSON.parse(out).code).toBe(403);
        expect(err).toMatch(/multiple teams/i);
        expect(err).toContain('1045');
        expect(process.exitCode).toBe(1);
    });

    it('does not resend a POST that got a 503: prints it once and exits 1', async()=>{
        mock_fetch.mockResolvedValue(res({title: 'Bad gateway'}, 503));
        const {out} = await capture(()=>handle_api('/v3/contacts', {body: '{"email":"a@b.co"}'}, ctx(), {}));
        expect(JSON.parse(out).code).toBe(503);
        expect(process.exitCode).toBe(1);
        expect(mock_fetch).toHaveBeenCalledTimes(1);
    });

    it('a POST whose connection broke after sending is an unknown outcome (exit 3)', async()=>{
        mock_fetch.mockRejectedValue(Object.assign(new TypeError('fetch failed'),
            {cause: Object.assign(new Error('ECONNRESET'), {code: 'ECONNRESET'})}));
        await expect(handle_api('/v3/contacts', {body: '{"email":"a@b.co"}'}, ctx(), {}))
            .rejects.toBeInstanceOf(Unknown_outcome_error);
        expect(mock_fetch).toHaveBeenCalledTimes(1);
    });
});

// Bytes a text read would change: a PNG signature (CR LF, a lone LF, a DOS EOF), a NUL, bytes that are not UTF-8, and
// a line that looks like a multipart boundary.
const BINARY = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0xc3, 0x28, 0x0d, 0x0a, 0x2d, 0x2d, 0x78]);

const write_file = (name: string, bytes: Buffer | string = BINARY): string=>{
    const f = path.join(dir, name);
    fs.writeFileSync(f, bytes);
    return f;
};

// A credential store that says whether the credential was asked for.
const watched_ctx = ()=>{
    const get = vi.fn(async()=>api_key_record);
    const c: Cli_context = {...ctx(), store: {get, set: async()=>{}, remove: async()=>true, keys: async()=>['dev']}};
    return {c, credential_read: ()=>get.mock.calls.length > 0};
};

const sent_init = (i = 0)=>mock_fetch.mock.calls[i][1] as RequestInit & {headers: Record<string, string>};

describe('handle_api --form', ()=>{
    // Catches a field read with a name the CLI chose, parts out of their order or merged under one name, a file read
    // as text (bytes changed), a lost file name or type, a path cut at a ';' as curl's suffixes would cut it, a value cut
    // at its second '=', an empty value dropped, and a Content-Type of the CLI's own that would hide fetch's boundary.
    it('sends each field as a part, in the order given: name=@path a file with its bytes, base name and type, '
        + 'name=value a text; as a POST with no Content-Type of its own', async()=>{
        mock_fetch.mockResolvedValue(res({id: 119857}, 201));
        const shot = write_file('shot.png');
        const notes = write_file('log;filename=other.txt', 'line one\n');
        const {out} = await capture(()=>handle_api('/v3/support/requests/CS-1234/attachments', {form: [
            `file=@${shot}`, 'note=a=b', `file=@${notes}`, 'empty=', 'label=café',
        ]}, ctx(), {}));
        const init = sent_init();
        expect(init.method).toBe('POST');
        expect(Object.keys(init.headers).map(k=>k.toLowerCase())).not.toContain('content-type');
        const form = init.body as FormData;
        expect([...form.keys()]).toEqual(['file', 'note', 'file', 'empty', 'label']);
        const [first, second] = form.getAll('file') as File[];
        expect([first.name, first.type]).toEqual(['shot.png', 'image/png']);
        expect(Buffer.from(await first.arrayBuffer())).toEqual(BINARY);
        expect([second.name, second.type]).toEqual(['log;filename=other.txt', 'text/plain']);
        expect(Buffer.from(await second.arrayBuffer()).toString()).toBe('line one\n');
        expect([form.get('note'), form.get('empty'), form.get('label')]).toEqual(['a=b', '', 'café']);
        expect(new Request('http://127.0.0.1/', {method: 'POST', body: form}).headers.get('content-type'))
            .toMatch(/^multipart\/form-data; boundary=\S+$/);
        expect(JSON.parse(out)).toEqual({code: 201, data: {id: 119857}});
    });

    it('takes the method from --method', async()=>{
        mock_fetch.mockResolvedValue(res({}, 200));
        await capture(()=>handle_api('/x', {form: [`file=@${write_file('a.txt', 'hi')}`], method: 'put'}, ctx(), {}));
        expect(sent_init().method).toBe('PUT');
        expect(sent_init().body).toBeInstanceOf(FormData);
    });

    // Catches a request spent, or a credential refreshed, on a call that could never be right, whichever field is
    // the wrong one.
    it.each([
        ['a field with no =', ()=>[{form: ['note=hi', 'shot.png']}, "'shot.png'"] as const],
        ['a field with no name', ()=>[{form: ['=hi']}, "'=hi'"] as const],
        ['a missing file', ()=>[{form: ['note=hi', `file=@${path.join(dir, 'missing.png')}`]}, path.join(dir, 'missing.png')] as const],
        ['a directory', ()=>[{form: [`file=@${write_file('a.png')}`, `other=@${dir}`]}, dir] as const],
        ['@- (stdin)', ()=>[{form: ['file=@-']}, 'file=@-'] as const],
        ['--body beside it', ()=>[{form: [`file=@${write_file('a.png')}`], body: '{"a":1}'}, '--body'] as const],
        ['--method GET', ()=>[{form: ['note=hi'], method: 'get'}, 'GET'] as const],
    ])('refuses %s: exit 2, usage.api, naming it, before the credential and any request', async(_name, given)=>{
        const [opts, named] = given();
        const {c, credential_read} = watched_ctx();
        const err = await handle_api('/x', opts, c, {}).catch(e=>e);
        expect(err).toBeInstanceOf(UsageError);
        expect([err.exit_code, err.code]).toEqual([2, 'usage.api']);
        expect(err.message).toContain(named);
        expect(credential_read()).toBe(false);
        expect(mock_fetch).not.toHaveBeenCalled();
    });

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
        'refuses a file it cannot read, with the system\'s reason as the hint', async()=>{
            const f = write_file('locked.png');
            fs.chmodSync(f, 0o000);
            const {c, credential_read} = watched_ctx();
            const err = await handle_api('/x', {form: ['note=hi', `file=@${f}`]}, c, {}).catch(e=>e);
            expect(err).toBeInstanceOf(UsageError);
            expect([err.exit_code, err.code]).toEqual([2, 'usage.api']);
            expect(err.message).toContain(f);
            expect(err.hint).toMatch(/EACCES/);
            expect(credential_read()).toBe(false);
            expect(mock_fetch).not.toHaveBeenCalled();
        });

    // Catches a trace that prints a file's bytes or a text's value (either may be private), and parts merged or out of
    // their order on the way to the trace.
    it('--verbose shows each part on a line of its own, in order: a file by its name, file name, type and size, a '
        + 'text by its name and size; never a file\'s bytes or a text\'s value', async()=>{
        mock_fetch.mockResolvedValue(res({id: 1}, 201));
        const f = write_file('notes.log', 'PRIVATE-LINE-OF-THE-FILE\n');
        const {err} = await capture(()=>handle_api('/x', {form: [`file=@${f}`, 'note=PRIVATE-VALUE', 'label=café']}, ctx(),
            {verbose: true}));
        expect(err).toContain('> POST https://api/x');
        expect(err).toContain([
            '> multipart/form-data: part "file", file "notes.log", text/plain, 25 bytes',
            '> multipart/form-data: part "note", text, 13 bytes',
            '> multipart/form-data: part "label", text, 5 bytes',
        ].join('\n'));
        expect(err).not.toContain('PRIVATE');
        expect(err).not.toContain('café');
        expect(err).not.toMatch(/^> content-type/im);
    });

    it('a form that got a 503 is printed once and exits 1; one whose answer was lost exits 3', async()=>{
        mock_fetch.mockResolvedValue(res({title: 'Service Unavailable'}, 503));
        const {out} = await capture(()=>handle_api('/x', {form: [`file=@${write_file('a.png')}`]}, ctx(), {}));
        expect(JSON.parse(out).code).toBe(503);
        expect(process.exitCode).toBe(1);
        expect(mock_fetch).toHaveBeenCalledTimes(1);
        mock_fetch.mockReset();
        mock_fetch.mockRejectedValue(Object.assign(new TypeError('fetch failed'),
            {cause: Object.assign(new Error('ECONNRESET'), {code: 'ECONNRESET'})}));
        const err = await handle_api('/x', {form: [`file=@${write_file('a.png')}`]}, ctx(), {}).catch(e=>e);
        expect(err).toBeInstanceOf(Unknown_outcome_error);
        expect(err.exit_code).toBe(3);
        expect(mock_fetch).toHaveBeenCalledTimes(1);
    });

    // Catches a call without the new option that changed on the wire: the JSON calls keep their type and body.
    it('a call without --form is sent as before: the CLI\'s three headers, application/json, the JSON text', async()=>{
        mock_fetch.mockResolvedValue(res({id: 1}, 201));
        await capture(()=>handle_api('/v3/contacts', {body: '{"email":"a@b.co"}'}, ctx(), {teamId: '7'}));
        expect(Object.keys(sent_init().headers)).toEqual(['Authorization', 'Content-Type', 'User-Agent', 'X-TEAM-ID']);
        expect(sent_init().headers['Content-Type']).toBe('application/json');
        expect(sent_init().body).toBe('{"email":"a@b.co"}');
    });
});

describe('handle_api --header', ()=>{
    // Catches a given header dropped (one named __proto__ too, which a plain object swallows), cut at its second colon,
    // or sent with the spaces around its value.
    it('adds each given header as typed, beside the CLI\'s own, its value cut at the first colon and trimmed', async()=>{
        mock_fetch.mockResolvedValue(res({id: 1}, 201));
        const {c, credential_read} = watched_ctx();
        await capture(()=>handle_api('/v3/sequences', {body: '{"name":"Q1"}', header: ['Idempotency-Key: 3f9c1e', 'X-Trace:  a:b:c \t',
            '__proto__: p']}, c, {}));
        // The refusals' "before the credential" holds only while this spy is live: a REPLY_API_KEY in the
        // environment is read first and leaves it unasked.
        expect(credential_read()).toBe(true);
        expect(sent_init().headers).toMatchObject({'Content-Type': 'application/json', 'Idempotency-Key': '3f9c1e', 'X-Trace': 'a:b:c'});
        expect(Object.entries(sent_init().headers)).toContainEqual(['__proto__', 'p']);
        expect(sent_init().body).toBe('{"name":"Q1"}');
    });

    it('goes with --form and with no body', async()=>{
        mock_fetch.mockImplementation(async()=>res({}, 200));
        await capture(()=>handle_api('/x', {form: [`file=@${write_file('a.png')}`], header: ['Idempotency-Key: k-1']}, ctx(), {}));
        await capture(()=>handle_api('/x', {header: ['Accept: application/json', 'X-Empty:']}, ctx(), {}));
        expect(sent_init(0).headers['Idempotency-Key']).toBe('k-1');
        expect(sent_init(0).body).toBeInstanceOf(FormData);
        expect(sent_init(1)).toMatchObject({method: 'GET', headers: {'Accept': 'application/json', 'X-Empty': ''}});
        expect(sent_init(1).body).toBeUndefined();
    });

    // Catches a credential, given with --header or sent back, printed in a trace that gets pasted into an issue, and a
    // header a caller debugs with (no bare "key" in the rule) hidden with them.
    it('--verbose shows a given header as it shows the others, and hides one whose name carries a credential, both ways', async()=>{
        mock_fetch.mockResolvedValue(new Response('{}', {status: 200, headers: {'Content-Type': 'application/json', 'X-Auth-Token': 'SECRET'}}));
        const {err} = await capture(()=>handle_api('/x', {header: ['Idempotency-Key: k-1', 'Cookie: s=SECRET',
            'Proxy-Authorization: Basic SECRET', 'X-Api-Key: SECRET']}, ctx(), {verbose: true}));
        expect(err).toContain('> Idempotency-Key: k-1');
        for (const name of ['Cookie', 'Proxy-Authorization', 'X-Api-Key'])
        {
            expect(err).toContain(`> ${name}: ••••••••`);
        }
        expect(err).toContain('< x-auth-token: ••••••••');
        expect(err).not.toContain('SECRET');
    });

    // A refusal never repeats a value, which may be a secret.
    const refuses = async(header: string[], ...named: string[])=>{
        const {c, credential_read} = watched_ctx();
        const err = await handle_api('/x', {body: '{}', header}, c, {}).catch(e=>e);
        expect(err).toBeInstanceOf(UsageError);
        expect([err.exit_code, err.code]).toEqual([2, 'usage.api']);
        for (const n of named)
        {
            expect(err.message).toContain(n);
        }
        expect(`${err.message} ${err.hint ?? ''}`).not.toContain('SECRET');
        expect(credential_read()).toBe(false);
        expect(mock_fetch).not.toHaveBeenCalled();
    };

    it.each([
        ['a line with no colon', ['Bearer SECRET'], 'Name: value'],
        ['an empty name', [': SECRET'], 'Name: value'],
        ['a name with a space', ['X Trace: SECRET'], "'X Trace'"],
        ['a name with a character HTTP refuses', ['X(Trace): SECRET'], "'X(Trace)'"],
        ['a line break in the value', ['X-Trace: SECRET\nX-Other: 1'], 'X-Trace', 'line break'],
        ['a carriage return in the value', ['X-Trace: SECRET\r'], 'X-Trace', 'line break'],
        ['a control character in the value', ['X-Trace: SECRET\u0001'], 'X-Trace'],
        ['a character beyond ASCII in the value', ['X-Trace: café SECRET'], 'X-Trace'],
        ['a character fetch cannot send at all', ['X-Trace: snow☃ SECRET'], 'X-Trace'],
        ['the same name twice, in another case', ['Idempotency-Key: SECRET', 'idempotency-key: SECRET'], 'idempotency-key', 'twice'],
    ])('refuses %s: exit 2, usage.api, before the credential and any request', async(_name, header, ...named)=>{
        await refuses(header, ...named);
    });

    // Catches a header of the CLI's own replaced, sent twice, or dropped without a word.
    it.each([
        ['authorization: Bearer SECRET', 'Authorization', '--api-key'],
        ['USER-AGENT: SECRET', 'User-Agent', 'REPLY_CLIENT'],
        ['content-type: SECRET', 'Content-Type', '--form'],
        ['x-team-id: SECRET', 'X-TEAM-ID', '--team-id'],
        ['X-User-Id: SECRET', 'X-USER-ID', '--user-id'],
        ['x-user-email: SECRET', 'X-User-Email', '--user-email'],
    ])('refuses %s: the CLI sets %s itself (%s)', async(line, name, way)=>{
        await refuses([line], name, way);
    });

    // Headers fetch rewrites without a word (Host, Connection) or fails the request on, which a write would report as
    // an outcome unknown (exit 3) although nothing was sent.
    it.each(['Host', 'Content-Length', 'Transfer-Encoding', 'Connection', 'Keep-Alive', 'Upgrade', 'Expect'])(
        'refuses %s, which the HTTP connection sets', async(name)=>{
            await refuses([`${name.toLowerCase()}: SECRET`], name);
        });

    // Catches a header the CLI comes to set that --header could still replace.
    it('refuses every header the CLI sets on a call', async()=>{
        mock_fetch.mockImplementation(async()=>res({}, 200));
        await capture(()=>handle_api('/x', {body: '{}'}, ctx(), {teamId: '7', userId: '9'}));
        await capture(()=>handle_api('/x', {form: [`file=@${write_file('a.png')}`]}, ctx(), {teamId: '7', userEmail: 'a@b.co'}));
        const names = new Set(mock_fetch.mock.calls.flatMap(([, init])=>Object.keys((init as {headers: object}).headers)));
        expect([...names].sort()).toEqual(['Authorization', 'Content-Type', 'User-Agent', 'X-TEAM-ID', 'X-USER-ID', 'X-User-Email']);
        mock_fetch.mockReset();
        for (const name of names)
        {
            await refuses([`${name}: SECRET`], name);
        }
    });
});

describe('content_type_of', ()=>{
    it.each([
        ['shot.png', 'image/png'], ['SHOT.PNG', 'image/png'], ['a.jpg', 'image/jpeg'], ['a.jpeg', 'image/jpeg'],
        ['a.gif', 'image/gif'], ['a.webp', 'image/webp'], ['a.pdf', 'application/pdf'], ['a.txt', 'text/plain'],
        ['a.log', 'text/plain'], ['a.md', 'text/markdown'], ['a.json', 'application/json'], ['a.har', 'application/json'],
        ['a.jsonl', 'application/x-ndjson'], ['a.csv', 'text/csv'], ['a.zip', 'application/zip'],
        ['a.bin', 'application/octet-stream'], ['Makefile', 'application/octet-stream'], ['.png', 'application/octet-stream'],
    ])('%s is %s', (name, type)=>{
        expect(content_type_of(name)).toBe(type);
    });
});

// The built CLI and Node's own fetch, with no stub: what a listener on 127.0.0.1 receives is read the way a server
// reads it, by a real multipart/form-data parser (Node's own Response.formData over the bytes and the Content-Type that
// arrived). It catches what a stub can't: a JSON Content-Type left on the form, a missing boundary, a part a server
// can't parse, bytes changed on the way, parts under the wrong names or out of their order, a body that can't be sent
// a second time, and a given header that doesn't reach the wire as typed.
describe('the built CLI sends a form that a server reads as it was sent', ()=>{
    const CLI = path.resolve(__dirname, '..', '..', '..', 'dist', 'index.js');

    type Arrived = {method?: string; url?: string; headers: http.IncomingHttpHeaders; body: Buffer};

    const listen = async(answers: [number, Record<string, string>, unknown][])=>{
        const arrived: Arrived[] = [];
        const server = http.createServer((req, res_)=>{
            const chunks: Buffer[] = [];
            req.on('data', (c: Buffer)=>chunks.push(c));
            req.on('end', ()=>{
                arrived.push({method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks)});
                const [status, headers, body] = answers[Math.min(arrived.length, answers.length) - 1];
                res_.writeHead(status, {'Content-Type': 'application/json', ...headers});
                res_.end(JSON.stringify(body));
            });
        });
        await new Promise<void>(resolve=>server.listen(0, '127.0.0.1', resolve));
        const {port} = server.address() as AddressInfo;
        return {url: `http://127.0.0.1:${port}`, arrived, close: ()=>new Promise<void>(r=>server.close(()=>r()))};
    };

    const parsed = async(a: Arrived): Promise<[string, File | string][]>=>{
        const form = await new Response(new Uint8Array(a.body), {headers: {'content-type': a.headers['content-type'] ?? ''}}).formData();
        return [...form.entries()];
    };

    const run_cli = (args: string[], env: NodeJS.ProcessEnv): Promise<{code: number | null; stdout: string; stderr: string}>=>
        new Promise(resolve=>{
            const child = spawn(process.execPath, [CLI, ...args], {env, stdio: ['ignore', 'pipe', 'pipe']});
            let stdout = '';
            let stderr = '';
            child.stdout.on('data', c=>{ stdout += c; });
            child.stderr.on('data', c=>{ stderr += c; });
            child.on('close', code=>resolve({code, stdout, stderr}));
        });

    it('two files under their own names and two texts, each with its name, order, file name, type, bytes or value, '
        + 'and a given header, sent again whole after a short 429', async()=>{
        expect(fs.existsSync(CLI), `${CLI} is missing: run \`npm run build\` first`).toBe(true);
        const fake = await listen([[429, {'Retry-After': '0'}, {title: 'Too Many Requests'}], [201, {}, {id: 119857}]]);
        try {
            fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({profiles: {local: {api_base: fake.url}}}));
            const env: NodeJS.ProcessEnv = {
                ...Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith('REPLY_'))),
                REPLY_CONFIG_DIR: dir, REPLY_PROFILE: 'local', REPLY_NO_UPDATE_CHECK: '1',
                HOME: dir, USERPROFILE: dir, APPDATA: dir, XDG_CONFIG_HOME: dir,
            };
            const shot = write_file('shot.png');
            const notes = write_file('notes.txt', 'first line\nsecond: ünïcode\n');
            const r = await run_cli(['--json', '-k', 'made-up-key', 'api', '/v3/support/requests/CS-1234/attachments',
                '--form', `file=@${shot}`, '--form', 'name=Sales voice', '--form', `notes=@${notes}`, '--form', 'languageCode=en',
                '--header', 'Idempotency-Key: 3f9c1e', '--header', 'X-Trace: a:b'], env);
            expect(r.code, r.stderr).toBe(0);
            expect(JSON.parse(r.stdout)).toEqual({code: 201, data: {id: 119857}});
            expect(fake.arrived).toHaveLength(2);
            // The parser below is undici, which also wrote the form and undoes its own escapes: the file part's own
            // lines, as a strict server reads them, are pinned on the raw bytes.
            expect(fake.arrived[0].body.toString('latin1'))
                .toContain('Content-Disposition: form-data; name="file"; filename="shot.png"\r\nContent-Type: image/png\r\n\r\n');
            for (const a of fake.arrived)
            {
                expect([a.method, a.url]).toEqual(['POST', '/v3/support/requests/CS-1234/attachments']);
                expect(a.headers.authorization).toBe('Bearer made-up-key');
                expect([a.headers['idempotency-key'], a.headers['x-trace']]).toEqual(['3f9c1e', 'a:b']);
                expect(a.headers['content-type']).toMatch(/^multipart\/form-data; boundary=\S+$/);
                const entries = await parsed(a);
                expect(entries.map(([name])=>name)).toEqual(['file', 'name', 'notes', 'languageCode']);
                const [[, png], [, voice], [, txt], [, language]] = entries as [string, File][];
                expect([png.name, png.type]).toEqual(['shot.png', 'image/png']);
                expect(Buffer.from(await png.arrayBuffer())).toEqual(BINARY);
                expect([txt.name, txt.type]).toEqual(['notes.txt', 'text/plain']);
                expect(Buffer.from(await txt.arrayBuffer())).toEqual(fs.readFileSync(notes));
                expect([voice, language]).toEqual(['Sales voice', 'en']);
            }
        } finally {
            await fake.close();
        }
    }, 30_000);
});

describe('assert_api_path', ()=>{
    it('accepts any path that starts with a slash', ()=>{
        for (const p of ['/v3/whoami', '/v3/contacts?top=5', '/', '//v3/whoami'])
        {
            expect(()=>assert_api_path(p)).not.toThrow();
        }
    });

    it('names MSYS and quotes back the two remedies that actually work', ()=>{
        try {
            assert_api_path('C:/Program Files/Git/v3/whoami');
            throw new Error('expected a UsageError');
        } catch (e) {
            const err = e as UsageError;
            expect(err).toBeInstanceOf(UsageError);
            // Exit 2 is the point: a real upstream 404 exits 1, so the two can never
            // be confused by a caller reading exit codes.
            expect(err.exit_code).toBe(2);
            expect(err.message).toContain('C:/Program Files/Git/v3/whoami');
            expect(err.hint).toMatch(/MSYS/);
            // The intended path is recovered from the mangled one, so the fix is
            // copy-pasteable rather than described.
            expect(err.hint).toContain('reply api //v3/whoami');
            expect(err.hint).toContain('MSYS_NO_PATHCONV=1 reply api /v3/whoami');
            // Quoting is the first thing anyone tries and it does not help; saying so
            // is the difference between an actionable error and a frustrating one.
            expect(err.hint).toMatch(/[Qq]uoting does not/);
        }
    });

    it('recovers the path for any version segment, not just v3', ()=>{
        try {
            assert_api_path('D:\\msys64\\v9\\sequences/12345');
            throw new Error('expected a UsageError');
        } catch (e) {
            expect((e as UsageError).hint).toContain('/v9/sequences/12345');
        }
    });

    it('gives plain guidance for a slashless path that is not shell mangling', ()=>{
        try {
            assert_api_path('v3/whoami');
            throw new Error('expected a UsageError');
        } catch (e) {
            const err = e as UsageError;
            expect(err.hint).toContain('start with a slash');
            expect(err.hint).not.toMatch(/MSYS/);
        }
    });
});

describe('read_body_arg', ()=>{
    it('parses inline JSON', ()=>{
        expect(read_body_arg('{"a":1}')).toEqual({a: 1});
    });

    it('reads @file', ()=>{
        const f = path.join(dir, 'body.json');
        fs.writeFileSync(f, '{"b":2}');
        expect(read_body_arg(`@${f}`)).toEqual({b: 2});
    });

    it('reads - from stdin (injected)', ()=>{
        expect(read_body_arg('-', ()=>'{"c":3}')).toEqual({c: 3});
    });

    it('returns undefined when absent', ()=>{
        expect(read_body_arg(undefined)).toBeUndefined();
    });

    it('throws UsageError on invalid JSON', ()=>{
        expect(()=>read_body_arg('nope')).toThrow(UsageError);
    });
});
