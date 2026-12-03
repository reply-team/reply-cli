#!/usr/bin/env node
import {Command, CommanderError} from 'commander';
import {PROGRAM_NAME, cli_version} from './config';
import {auth_command} from './commands/auth';
import {profile_command} from './commands/profile';
import {team_command} from './commands/team';
import {api_command} from './commands/api';
import {skills_command} from './commands/skills';
import {install_command} from './commands/install';
import {
    sequence_command, contact_list_command, contact_command, inbox_command, account_command, schedule_command, direct_send_command,
    live_data_command,
} from './operations/commands';
import {update_notice} from './selfupdate/notice';
import {CliError, format_hint} from './utils/errors';
import {info, set_quiet} from './utils/output';

// Route every command through commander's throwing mode so usage errors reach
// our handler and map to exit code 2 (vs 1 for runtime/API failures).
const set_exit_override = (cmd: Command): void=>{
    cmd.exitOverride();
    for (const sub of cmd.commands)
    {
        set_exit_override(sub);
    }
};

const build_program = (): Command=>{
    const program = new Command();
    const PREFIX = PROGRAM_NAME.toUpperCase();
    program
        .name(PROGRAM_NAME)
        .description('Command-line interface for Reply.io.')
        .version(cli_version(), '-v, --version')
        .option('-k, --api-key <key>', 'API key (overrides env var and stored credential)')
        .option('-p, --profile <name>', 'Named backend profile (default: prod)')
        .option('--team-id <id>', `Team/workspace to act in (X-TEAM-ID); else ${PREFIX}_TEAM_ID or the profile`)
        .option('--user-id <id>', 'Act as this user id — organization API keys only (X-USER-ID)')
        .option('--user-email <email>', 'Act as this user email — organization API keys only (needs a team id)')
        .option('--json', 'Output compact JSON to stdout')
        .option('--pretty', 'Output indented JSON to stdout')
        .option('--verbose', 'Print the full request/response to stderr, credentials and links redacted (api, account)')
        .option('-q, --quiet', 'Suppress progress messages on stderr (warnings and errors still shown)')
        .showHelpAfterError();

    // Apply --quiet before any command action runs, so progress output is
    // silenced for the whole invocation.
    program.hook('preAction', ()=>{set_quiet(program.opts().quiet === true);});

    const WORK = 'Work with your Reply account:';
    const SETUP = 'Setup:';
    for (const c of [
        sequence_command, contact_list_command, live_data_command, contact_command, inbox_command, account_command, schedule_command,
        direct_send_command, api_command,
    ])
    {
        program.addCommand(c.helpGroup(WORK));
    }
    for (const c of [auth_command, profile_command, team_command, skills_command, install_command])
    {
        program.addCommand(c.helpGroup(SETUP));
    }
    // Named explicitly so it takes the Setup group; the implicit one would sit in a group of its own.
    program.commandsGroup(SETUP).helpCommand('help [command]', 'display help for command');

    program.addHelpText('after', `
Credential precedence:
  1. --api-key <key>   2. ${PREFIX}_API_KEY env   3. stored credential

Profiles (which backend to talk to):
  Precedence: --profile <name>  >  ${PREFIX}_PROFILE  >  current profile  >  default (prod).
  Define your own profiles under "profiles" in the config file, e.g.:
    { "profiles": { "dev": { "authority": "https://…", "api_base": "https://…" } } }
  Then set one as current so you don't repeat --profile:
    ${PROGRAM_NAME} profile use dev        # used until you change it
    ${PROGRAM_NAME} profile list           # see all, * marks current
    ${PROGRAM_NAME} profile current
    ${PROGRAM_NAME} profile show [name]    # backend, team, auth (no secrets)
    ${PROGRAM_NAME} profile rename <old> <new>
    ${PROGRAM_NAME} profile delete <name>  # also removes its stored credential
    ${PROGRAM_NAME} profile unset <name> <field>   # clear authority|api_base|team-id

Team & acting user (headers):
  --team-id <id>    Team/workspace to act in. Precedence: --team-id > ${PREFIX}_TEAM_ID > profile team_id.
                    Pin one on a profile: ${PROGRAM_NAME} profile set <name> --team-id <id>
  --user-id <id> / --user-email <email>   Identify the acting user for an ORGANIZATION API key.
                    Flag-only (never env, never stored); pass exactly one; --user-email also needs a team id.
  Team commands (see & set the current profile's team):
    ${PROGRAM_NAME} team list              # teams you can act in (* marks the profile's)
    ${PROGRAM_NAME} team current           # pinned + effective team
    ${PROGRAM_NAME} team use <id>          # pin a team on the current profile
    ${PROGRAM_NAME} team clear             # remove the pin

Work commands (JSON out; exit 0 done, 1 failed, 2 usage, 3 outcome unknown):
    echo '{"email":"ann@example.com","first_name":"Ann"}' | ${PROGRAM_NAME} sequence add-contact 123 --contact -
    ${PROGRAM_NAME} sequence start 123 --expect-contacts 40
    ${PROGRAM_NAME} contact opt-out --contact-id 456
    ${PROGRAM_NAME} inbox list --contact-id 456
    ${PROGRAM_NAME} account list --channel linkedin
    ${PROGRAM_NAME} schedule list
  Each command's --help lists its flags, its result and its error codes.

Raw API (agent/CI escape hatch) — docs: https://docs.reply.io/api-reference/introduction
  Use the path as in the docs (starts with /v3); the query string goes in the path.
    ${PROGRAM_NAME} api /v3/whoami                   # GET your identity + team
    ${PROGRAM_NAME} api /v3/sequences                # GET list of sequences
    ${PROGRAM_NAME} api /v3/contacts --body @c.json  # POST (a body switches method; schema per docs)
    ${PROGRAM_NAME} api /v3/support/requests/CS-1234/attachments --form file=@shot.png
                                           # POST multipart/form-data: name=@path a file, name=value a text
    ${PROGRAM_NAME} api /v3/sequences --body @s.json --header 'Idempotency-Key: 3f9c1e'
                                           # a request header of your own (repeat for more)
    ${PROGRAM_NAME} api /v3/whoami --verbose         # full req/resp to stderr (creds redacted)
  Prints {code, data}; exits non-zero on HTTP >= 400.

Keeping the CLI current:
  ${PROGRAM_NAME} install                  # update to the newest release, or say how
  ${PROGRAM_NAME} install --dry-run        # report only; exits 1 when an update exists
  ${PROGRAM_NAME} --version                # mentions a newer release when there is one
  ${PREFIX}_NO_UPDATE_CHECK=1        # never check for a newer release

Configuration (env vars):
  ${PREFIX}_API_KEY      API key used as the bearer credential
  ${PREFIX}_PROFILE      Profile to use (same as --profile)
  ${PREFIX}_TEAM_ID      Team/workspace id (same as --team-id)
  ${PREFIX}_CONFIG_DIR   Override the per-user config directory

Examples:
  ${PROGRAM_NAME} auth login
  echo <key> | ${PROGRAM_NAME} auth login --with-token
  ${PROGRAM_NAME} --profile dev auth whoami --json
  ${PROGRAM_NAME} auth status
  ${PROGRAM_NAME} team list
  ${PROGRAM_NAME} api /v3/sequences
  ${PROGRAM_NAME} skills install
  ${PROGRAM_NAME} skills list --json
  ${PROGRAM_NAME} install
`);

    return program;
};

const wants_json = (): boolean=>
    process.argv.includes('--json') || process.argv.includes('--pretty');

const main = async(): Promise<void>=>{
    const program = build_program();
    set_exit_override(program);
    await program.parseAsync(process.argv);
};

// --version is the only command allowed to check for a newer release. The
// version itself is already on stdout by the time we get here; the hint is
// status, so it follows on stderr — and only when update_notice allows it.
const version_hint = async(): Promise<void>=>{
    try {
        const hint = await update_notice({
            json: wants_json(),
            quiet: process.argv.includes('-q') || process.argv.includes('--quiet'),
        });
        if (hint)
        {
            info(hint);
        }
    } catch {
        // A hint is never worth failing --version over.
    }
};

void main().catch(async(error: unknown)=>{
    if (error instanceof CommanderError)
    {
        // commander has already written help/usage text; help & version exit 0,
        // any other usage problem exits 2.
        const ok = error.code === 'commander.helpDisplayed'
            || error.code === 'commander.version'
            || error.code === 'commander.help';
        if (error.code === 'commander.version')
        {
            await version_hint();
        }
        process.exit(ok ? 0 : 2);
    }
    if (error instanceof CliError)
    {
        if (wants_json())
        {
            console.error(JSON.stringify(error.to_json()));
        }
        else
        {
            console.error(error.message);
            if (error.hint)
            {
                console.error(format_hint(error.hint));
            }
        }
        process.exit(error.exit_code);
    }
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
});

export {build_program};
