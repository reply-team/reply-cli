# Contributing

Anyone can clone the repo, build it, and open a pull request — contributions and
bug reports are welcome. Merges are restricted: only Reply employees can approve
and merge a PR. Open one from a branch (or a fork), and a maintainer will review.

## Prerequisites

[Node.js](https://nodejs.org) 20 or newer.

## Setup

```sh
npm install
npm run build     # compile TypeScript to dist/
npm test          # run the test suite (vitest)
npm link          # put the built `reply` binary on your PATH
```

## Tests

The suite is fully offline — no test contacts the Reply.io API or the identity
server. `fetch` is stubbed, and the OAuth loopback flow is exercised against a
local `127.0.0.1` listener with an injected browser stub. Some tests run built
CLI processes (`dist/`) against a fake identity server on `127.0.0.1` (two
refreshing one sign-in together, a logout during a refresh, a logout the server
refuses, a browser sign-in with the test as the browser), so run `npm run build`
before `npm test`. CI runs the build and tests on Linux and Windows.

`npm run smoke:hosts` is a separate check that runs `reply skills install`
entirely inside a throwaway `HOME`/`USERPROFILE` sandbox, and proves your real
home is untouched with a before/after filesystem snapshot. Native hosts
(Claude Code, Codex) are only genuinely exercised when actually installed —
each is additionally pointed at a throwaway config directory
(`CLAUDE_CONFIG_DIR`, `CODEX_HOME`) so its real plugin state is untouched
either way. Flat-directory hosts (Cursor, Gemini CLI, GitHub Copilot) are
always *simulated* inside the sandbox, regardless of what is really on your
machine — that's deliberate, since it's the only way the flat-directory
install path gets exercised at all. It is not part of `npm test` because it
clones from GitHub and, for native hosts, needs a real assistant installed to
exercise for real.

## Conventions

- Data is written to stdout; status and error messages go to stderr.
- `--json` emits compact JSON and `--pretty` indented JSON. On either, an error
  is a single machine-readable line:
  `{"error":{"status":…,"code":…,"title":…,"detail":…,"hint":…}}`.
- Exit codes: `0` success, `1` API or runtime failure, `2` usage error.
- Secrets are never printed; token and key fields are redacted in all output.

## Signing in

`reply auth login` runs the OAuth authorization-code flow with PKCE (RFC 7636)
through the browser and a loopback listener on `127.0.0.1` (RFC 8252). The
authorize request always carries `prompt=login`, so the identity server shows its
sign-in form even while the browser still holds a session there; without it, a
profile meant for a second login would be signed in silently as whoever last
signed in from that browser.

Once the new credentials are stored, a login, by browser or `--with-token`, checks
the profile's own team pin (its `team_id` in `config.json`; a pin is never
inherited from another profile) against the teams those credentials can act in,
read as `reply team list` reads them, with the pin sent as `X-TEAM-ID` (for a
browser sign-in, Reply refuses a team the login isn't in with `TEAM_NOT_ACCESSIBLE`
and lists every team it is in; a user or team API key acts as its own user whatever
the header says, while an organization key reads it). A pin that isn't one of them
is cleared as `reply profile unset <profile> team-id` clears it, one stderr line
names it, and `--json` adds `cleared_team_id`. With no pin, a login in one team works
in it, and a login in several is asked to choose (`TEAM_REQUIRED`). The credentials
are stored first, so a good login survives a failed read: a read that is refused,
fails, or gets no answer within 20 s keeps the pin and says so on stderr. A team given
to the login with `--team-id` or `REPLY_TEAM_ID` is sent with the read but is never
stored, so it is never cleared.

The teams are read without holding `credentials.json.lock` (below). The clear takes
it, reads the record again, and clears the pin only while the record is still this
login's and the pin still the one judged, in the same read and rewrite of
`config.json` (`profile set` and `team use` write that file without the lock). So a
sign-in another process stored meanwhile is never judged by this login's teams.
Nothing is sent while the lock is held, so the time budget below is unchanged.

## Credentials on disk

Credentials are stored as JSON in the config directory (`~/.config/reply`, or
`%APPDATA%\reply` on Windows), created `0600` inside a `0700` directory — the
same plaintext-file model as `gh`, `aws`, and `az`. On Windows the strict mode
bits are a no-op and it relies on the per-user `%APPDATA%` ACLs, as those tools
do.

Each record is keyed by profile name, so multiple accounts never collide even
when they hit the same backend. A record is either an OAuth entry (access token
+ refresh token + expiry) or an API-key entry. The store sits behind a
`CredentialStore` interface so an OS-keychain backend can be added later without
touching callers.

Every write (a refresh, `auth login`, `auth logout`, a profile rename or delete)
reads, changes and rewrites the whole file while holding `credentials.json.lock`
beside it, and the rewrite is a temp file renamed into place. While another
program has the file open (an antivirus scan, say), Windows can refuse the
write's read of the file and its rename over it; the two are retried together,
for about 5 s in all, before the write fails. A refresh and a logout also read the
record once under the lock before their request to the identity server, and that
read isn't retried: a refused read fails the command at once, before anything is
sent, which keeps their time under the lock within the sum given below. The lock
file is created exclusively and holds the holder's pid, host name, pid namespace
(on Linux) and the time it was taken. A lock older than 30 s, or whose holder is gone, is taken
over; a live one is waited on for up to 45 s. The pid is trusted only on the host
and in the pid namespace that wrote it: sandboxes and containers that give each
command a pid namespace of its own give them equal pids, so elsewhere a lock is
judged by its age alone. A Linux process that can't read its own pid namespace
(a sandbox that hides `/proc`) trusts no other process's pid. A lock is
only ever removed, by its holder letting go or by a takeover, under a second
exclusive file, `credentials.json.lock.guard`, after reading it again, so no
process removes a lock it hasn't just checked. Letting go is best effort: a lock
left behind is taken over by the same rules.

Expired OAuth tokens refresh automatically, one process at a time: the identity
server hands out one-time refresh tokens, so two processes refreshing together
would otherwise spend the same one. Under the lock the record is read again, and
a token another process already refreshed is used with no request sent. The token
request times out after 20 s, and the new record is stored as soon as the answer
is read. What a failed refresh does:

| The token endpoint's answer | The stored record | The command fails with |
|---|---|---|
| `400` `invalid_grant` | removed — unless the file by then holds another record (another process refreshed first): that one is used, nothing is removed, and the command goes on | `auth.refresh_failed`, exit 2 |
| another OAuth error, `400` or `401` with an `error` | kept | `auth.refresh_failed`, exit 2 |
| `429` | kept | `rate_limited`, exit 1, with `retry_after` when it sent `Retry-After` |
| a `5xx`, any other status, a `2xx` that isn't a token answer, a timeout, a network error, or a lock wait that ran out | kept | `reply.unavailable`, exit 1 |

The error carries the failed refresh under `details.refresh`: `status` (the token
endpoint's HTTP status) and `error` (its OAuth error code) when it answered, and
`reason` (`timeout`, `network`, `unreadable` or `lock_wait`) when no usable
answer came. The top-level `status` stays unset, since it is Reply's answer to the
command itself, and no token or request body is ever printed.

`auth logout` ends an OAuth sign-in at the identity server before it removes the
record. Holding the lock once, it reads the record, posts its refresh token to the
revocation endpoint (`/connect/revocation`, RFC 7009, with
`token_type_hint=refresh_token` and the CLI's client id) and removes the record,
so a refresh by another process can't store a newer token in between that would
stay valid at the server. The revocation times out after 20 s, as the token
request does, so a logout holds the lock no longer than a refresh: one request of
up to 20 s and one write of about 5 s at most, inside the 30 s after which a lock
is taken over. Only a stall past that (a suspended machine, say) lets another
process take the lock over and store a newer token; the removal's own read sees
that the record changed, and the logout reports the sign-in as not ended. The
record is removed whatever the answer. A `2xx` counts as confirmed (RFC 7009
answers `200` for a token the server doesn't know, too). A redirect isn't
followed, so the token is posted nowhere else. A redirect, another status, a
timeout, a network error or a record that changed leaves one warning line on
stderr and `revoked: false` under `--json`. Nothing is sent for an API-key record
or when nothing is stored, and an API key, stored or from `--api-key` or
`REPLY_API_KEY`, is never sent.

## Credential resolution

Resolved in strict order, first hit wins:

1. `--api-key <key>` flag
2. `REPLY_API_KEY` environment variable
3. the stored credential (from `auth login`)

The flag and env var are ephemeral — used for the current invocation only, never
written to disk. There is no `.env` file lookup.

## Testing against a non-prod backend

Profiles inherit the built-in prod URLs; override them to point a profile at
another environment (internal testing only):

```sh
reply profile add dev \
  --authority https://oauth.dev.replyapp.io \
  --api-base  https://api.dev.reply.io
reply --profile dev auth login
```

Any field left off is inherited from the default (prod). Profiles live in
`config.json` in the config directory and can also be hand-edited:

```jsonc
// ~/.config/reply/config.json
{ "profiles": { "dev": { "authority": "https://…", "api_base": "https://…" } } }
```

## Packages: public vs internal

The same source ships as **two npm packages** (both expose the `reply` bin —
identical commands and flags; only the package name and registry differ):

| Package | Registry | For | Install |
|---|---|---|---|
| `reply-cli` | public npm | end users | `npm install -g reply-cli` |
| `@reply-team/reply-cli` | GitHub Packages | the team, to test pre-release builds | see below |

A public `X.Y.Z` is byte-for-byte the internal tag `vX.Y.Z` — promoted, not rebuilt
differently.

To install an **internal build** (the newest green `main`, published on every
qualifying merge), point the `@reply-team` scope at GitHub Packages and authenticate
with a GitHub token that has `read:packages`:

```sh
npm config set @reply-team:registry https://npm.pkg.github.com
npm config set //npm.pkg.github.com/:_authToken <GITHUB_TOKEN>   # read:packages
npm install -g @reply-team/reply-cli          # newest internal build (@latest)
npm install -g @reply-team/reply-cli@0.3.0    # a specific build
```

`reply install` works on an internal build too, and keeps you on the internal
channel: it reads the package name it is running as, so it will never move you
between the two. Because the internal package lives on GitHub Packages, the
registry line and the `read:packages` token above have to be in place — the
command reminds you of both if the update fails. What it compares against is the
newest release of any kind, pre-releases included, which is exactly the internal
stream; the public channel compares against the promoted release instead.

## Releases

Releases are automated with [semantic-release](https://semantic-release.gitbook.io/).

### Internal builds (automatic)

Every merge to `main` runs CI. If the merged commits include a `feat:` or `fix:`
(per Conventional Commits), semantic-release:

- computes the next semver version,
- publishes it to GitHub Packages under `@latest`
  (`npm install -g @reply-team/reply-cli`),
- pushes a `vX.Y.Z` git tag, and
- creates a **pre-release** GitHub Release whose notes are the changelog.

Commits that only touch docs/CI/chores (`docs:`, `ci:`, `chore:`, `test:`) do not
produce a release. A PR touching only `README.md` / `docs/**` skips the build (the
test matrix doesn't run) and never publishes; such a merge to `main` doesn't start
the workflow at all.

`package.json`'s `version` is intentionally `0.0.0-development` — the real version
of record is the git tag / GitHub Release / published package. Do not hand-edit it.

Commit messages are enforced by commitlint (a local `commit-msg` hook and a PR
check), because the version bump is derived from them.

### Public npm release (manual)

To ship a tested build to the public `reply-cli` package on npmjs, run the
**publish-public** workflow (Actions → Run workflow) with a `vX.Y.Z` tag. It rebuilds
from that tag, publishes to public npm via **OIDC trusted publishing** (no token) with
provenance, and flips that tag's GitHub Release from pre-release to full/latest. The
publish is gated by the `npm-public` environment — a `release-mergers` reviewer must
approve it. A public `X.Y.Z` is byte-for-byte the internal tag `vX.Y.Z`.

## Versioning & compatibility

reply-cli follows [Semantic Versioning](https://semver.org). The version is derived
automatically from Conventional Commit messages: `fix:` → patch, `feat:` → minor; a
major bump happens only when we explicitly declare one.

### Pre-1.0 (current)

While the version is `0.x` the CLI is still stabilizing, so — per semver's 0.x rule —
a **minor** release (`0.x.0`) may contain breaking changes. Pin an exact version if you
need stability before 1.0.0. We will cut **1.0.0** once the command surface and the
`--json` output are declared stable.

Contributor rule: **do not use `!` / `BREAKING CHANGE:` in commits while on 0.x** — a
breaking change rides in a normal `feat:` minor. (Otherwise semantic-release would jump
straight to 1.0.0.)

### What counts as breaking (the compatibility surface)

From 1.0.0 onward, a **major** bump is required to:

- remove or rename a command, flag, or argument;
- change the meaning of an **exit code**;
- change the **`--json` / `--pretty` output shape** (field names, types, structure);
- change the **config-file format** or a `REPLY_*` **environment variable**;
- raise the minimum **Node.js** version.

Additive changes (a new command, a new optional flag, a new field in `--json`) are
**minor**. Fixes that don't touch the above are **patch**.

### Deprecation

Before removing anything in the compatibility surface, we **deprecate it first**: it
keeps working and prints a warning on **stderr** (never stdout, so `--json` stays clean)
for at least **one minor release**. Removal happens only in a later **major**.
