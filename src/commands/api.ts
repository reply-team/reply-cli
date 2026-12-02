import fs from 'fs';
import nodepath from 'path';
import {Command} from 'commander';
import {build_context, type Cli_context} from '../context';
import {request_raw, type Raw_response, type Upload} from '../utils/client';
import {team_error_guidance} from '../teams';
import {authed} from './authed';
import {UsageError} from '../utils/errors';
import {read_json_arg, read_all_stdin} from '../utils/json-arg';
import {print, warn, REDACTED, type Print_opts} from '../utils/output';

type Global_opts = {
    apiKey?: string;
    profile?: string;
    teamId?: string;
    userId?: string;
    userEmail?: string;
    json?: boolean;
    pretty?: boolean;
    verbose?: boolean;
};

const read_globals = (cmd: Command): Global_opts=>{
    const o = cmd.optsWithGlobals();
    return {
        apiKey: o.apiKey, profile: o.profile,
        teamId: o.teamId, userId: o.userId, userEmail: o.userEmail,
        json: o.json, pretty: o.pretty, verbose: o.verbose,
    };
};

// curl -v-style request/response trace to stderr (keeps stdout the clean
// {code, data}). Authorization is already redacted by request_raw; redact any
// cookie header defensively.
const print_trace = (r: Raw_response): void=>{
    const lines = [`> ${r.request.method} ${r.request.url}`];
    for (const [k, v] of Object.entries(r.request.headers))
    {
        lines.push(`> ${k}: ${v}`);
    }
    if (r.request.body)
    {
        lines.push('>', `> ${r.request.body}`);
    }
    const u = r.request.upload;
    if (u)
    {
        lines.push('>', `> multipart/form-data: part "${u.part}", file "${u.file_name}", ${u.content_type}, ${u.size} bytes`);
    }
    lines.push(`< ${r.status}`);
    for (const [k, v] of Object.entries(r.response_headers))
    {
        lines.push(`< ${k}: ${/cookie/i.test(k) ? REDACTED : v}`);
    }
    console.error(lines.join('\n'));
};

const print_opts = (g: Global_opts): Print_opts=>({json: g.json, pretty: g.pretty});

const ALLOWED_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

// Parse the --body argument: inline JSON, @<file>, or '-' for stdin. Injectable
// stdin reader keeps it unit-testable.
const read_body_arg = (raw: string | undefined, read_stdin: () => string = read_all_stdin): unknown=>
    raw === undefined ? undefined : read_json_arg(raw, {flag: '--body', what: 'body', code: 'usage.api', read_stdin});

// Every upload of Reply's v3 API takes the file in one part of this name.
const UPLOAD_PART = 'file';

const CONTENT_TYPES: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    pdf: 'application/pdf', txt: 'text/plain', log: 'text/plain', md: 'text/markdown', json: 'application/json',
    har: 'application/json', jsonl: 'application/x-ndjson', csv: 'text/csv', zip: 'application/zip',
};

const content_type_of = (file_name: string): string=>
    CONTENT_TYPES[nodepath.extname(file_name).slice(1).toLowerCase()] ?? 'application/octet-stream';

// The file's bytes as they are on disk, read whole before anything is sent: an upload is sent again after a failure
// to connect or a short 429, which a stream could not be.
const read_upload = (file: string | undefined): Upload | undefined=>{
    if (file === undefined)
    {
        return undefined;
    }
    if (file === '-')
    {
        throw new UsageError('--file takes the path of a file; \'-\' (stdin) is not supported.', {
            code: 'usage.api', hint: 'Write the content to a file and give its path.',
        });
    }
    let bytes: Buffer;
    try {
        if (fs.statSync(file).isDirectory())
        {
            throw new UsageError(`Could not read the --file '${file}': it is a directory.`, {code: 'usage.api'});
        }
        bytes = fs.readFileSync(file);
    } catch (e) {
        if (e instanceof UsageError)
        {
            throw e;
        }
        throw new UsageError(`Could not read the --file '${file}'.`, {code: 'usage.api', hint: (e as Error).message});
    }
    const file_name = nodepath.basename(file);
    return {part: UPLOAD_PART, file_name, content_type: content_type_of(file_name), bytes};
};

const resolve_method = (flag: string | undefined, has_body: boolean): string=>{
    if (flag === undefined)
    {
        return has_body ? 'POST' : 'GET';
    }
    const m = flag.trim().toUpperCase();
    if (!ALLOWED_METHODS.includes(m))
    {
        throw new UsageError(`--method must be one of ${ALLOWED_METHODS.join(', ')}.`, {
            code: 'usage.api', hint: `Got: ${flag}`,
        });
    }
    return m;
};

// A drive-prefixed path is the signature of MSYS/Cygwin path conversion, not of
// anything a caller would type: Git Bash on Windows rewrites a leading-slash
// argument into a Windows path before the CLI is even started.
const MSYS_DRIVE = /^[A-Za-z]:[\\/]/;
// Recover the intended path out of a mangled one, so the fix can be quoted back
// verbatim instead of described. `C:/Program Files/Git/v3/whoami` -> `v3/whoami`.
// Both separators, because MSYS emits forward slashes but a path pasted from cmd
// arrives with backslashes.
const VERSION_SEGMENT = /[\\/](v\d+[\\/].*)$/;

// The request URL is built literally as api_base + path, so a path that is not a
// path silently produces a nonsense URL and a 404 — indistinguishable from an
// endpoint that genuinely does not exist. That is not hypothetical: an agent hit
// exactly this under Git Bash and told its user a documented feature was "not
// enabled on this account". Refuse instead, before spending a request, and exit 2
// (usage) so the failure cannot be mistaken for an upstream one.
const assert_api_path = (path: string): void=>{
    if (path.startsWith('/'))
    {
        return;
    }
    const recovered = path.match(VERSION_SEGMENT)?.[1].replace(/\\/g, '/');
    const intended = recovered ? `/${recovered}` : '/v3/whoami';
    const hint = MSYS_DRIVE.test(path)
        ? [
            'Your shell rewrote the argument before the CLI saw it: Git Bash / MSYS on',
            'Windows turns a leading-slash argument into a Windows path. Quoting does not',
            'help — quotes are removed before the conversion. Any of these does:',
            `  reply api /${intended}`,
            `  MSYS_NO_PATHCONV=1 reply api ${intended}`,
            '  ...or run the same command from PowerShell or cmd.',
        ].join('\n')
        : `Paths are taken verbatim from the docs and start with a slash, e.g. ${intended}.`;
    throw new UsageError(`The path must start with '/' — got '${path}'.`, {code: 'usage.api', hint});
};

// Raw passthrough to a v3 endpoint. Prints {code, data} for any status; exits 1
// on >=400. On a team/user-resolution conflict, adds tailored guidance to stderr
// — this is the workload surface where such guidance belongs.
type Api_opts = {method?: string; body?: string; file?: string};

const handle_api = async(
    path: string, opts: Api_opts, ctx: Cli_context, g: Global_opts,
): Promise<void>=>{
    assert_api_path(path);
    if (opts.file !== undefined && opts.body !== undefined)
    {
        throw new UsageError('Give --file or --body, not both: either one is the whole request body.', {code: 'usage.api'});
    }
    const upload = read_upload(opts.file);
    const body = read_body_arg(opts.body);
    const method = resolve_method(opts.method, body !== undefined || upload !== undefined);
    if (upload && method === 'GET')
    {
        throw new UsageError('--file cannot go with GET: a GET carries no body.', {
            code: 'usage.api', hint: 'Leave --method out for a POST, or give POST, PUT, PATCH or DELETE.',
        });
    }
    const {token, headers} = await authed(ctx, g);
    // Literal: the request URL is exactly api_base + the path the caller typed.
    const resp = await request_raw(ctx.api_base, token, method, path, body, {headers, ...(upload ? {upload} : {})});
    const {status, data} = resp;
    if (g.verbose)
    {
        print_trace(resp);
    }
    print({code: status, data}, print_opts(g));
    if (status >= 400)
    {
        process.exitCode = 1;
        const guidance = team_error_guidance(status, data);
        if (guidance)
        {
            warn(guidance);
        }
    }
};

const api_command = new Command('api')
    .argument('<path>', 'v3 path as in the docs, e.g. /v3/whoami; query goes in the path')
    .option('--method <verb>', 'HTTP method (default GET; POST when --body or --file is given)')
    .option('--body <json>', 'JSON body: inline, @file, or - for stdin')
    .option('--file <path>', 'Send a file as multipart/form-data, in one part named "file"')
    .description('Raw authenticated request to a v3 endpoint; prints {code, data}')
    .addHelpText('after',
        '\nDocs: https://docs.reply.io/api-reference/introduction\n'
        + '\nUse the path exactly as in the docs (starts with /v3); the query string\n'
        + 'goes in the path.\n'
        + '\nExamples:\n'
        + '  reply api /v3/whoami                        # your identity + team\n'
        + '  reply api /v3/sequences                     # list sequences\n'
        + '  reply api /v3/contacts --pretty             # list contacts (indented)\n'
        + '  reply api /v3/sequences/12345               # one sequence by id\n'
        + '  reply api /v3/contacts --body @contact.json # create a contact (POST; body per docs)\n'
        + '  echo \'<json>\' | reply api /v3/contacts --body -   # body from stdin\n'
        + '  reply api /v3/support/requests/CS-1234/attachments --file shot.png   # upload a file\n'
        + '\n--file sends the file\'s bytes as they are, with its name and a type from its\n'
        + 'extension (application/octet-stream when the CLI does not know it).\n'
        + '\nGit Bash / MSYS on Windows rewrites a leading-slash argument into a Windows\n'
        + 'path, and quoting does not help. Double the slash — reply api //v3/whoami —\n'
        + 'or set MSYS_NO_PATHCONV=1. PowerShell, macOS and Linux are unaffected.')
    .action(async function(this: Command, path: string) {
        const g = read_globals(this);
        const o = this.opts();
        await handle_api(path, {method: o.method, body: o.body, file: o.file}, build_context({profile: g.profile}), g);
    });

export {api_command, handle_api, read_body_arg, assert_api_path, content_type_of};
