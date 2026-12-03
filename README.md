# Reply CLI

`reply` is the command-line interface for [Reply.io](https://reply.io). Sign in
once and every Reply.io API request runs as you — from your terminal or your
scripts. Today it handles authentication and identity, and `reply api` gives you
authenticated access to the full v3 API; higher-level commands for sequences,
contacts, and the inbox are on the way.

## Installation

`reply` runs on [Node.js](https://nodejs.org) **20 or newer** — check yours with
`node --version`, and install or upgrade Node first if it is older. Then install
the CLI globally from npm:

```sh
npm install -g reply-cli
```

```sh
reply --version
```

That is the whole installation. There is nothing else to run.

## Staying up to date

One command keeps the CLI current:

```sh
reply install
```

It looks up the newest release, and when it can update your copy safely it runs
npm for you and reports the result:

```
✓ reply 0.4.0 → 0.5.0 installed
```

Already on the newest release, it says so and does nothing. Where the copy is
not ours to change — installed inside a project, run through `npx`, or built
from a checkout — it prints the exact command that fits your setup and leaves
everything alone. It exits non-zero whenever an update exists and was not
applied, so `reply install --dry-run` works as a check in CI.

`reply --version` mentions a newer release when there is one:

```
0.4.0
reply 0.4.0 → 0.5.0 available · run `reply install`
```

That check reads the public GitHub releases, is cached for a day, times out
after a second and a half, and stays silent when it fails. It never runs for any
other command, and never at all with `--json`, when output is piped, in CI, or
with `REPLY_NO_UPDATE_CHECK=1` set.

## Where this fits

Reply's agentic toolkit is two pieces, with the skills that teach an agent to use them
carried in this package. They are complementary, not alternatives:

| | What it is | When you want it |
|---|---|---|
| **reply CLI** (this repo) | `npm i -g reply-cli` — authenticated access to *every* v3 endpoint via `reply api`, and the Reply skills (`reply skills install`) | Your agent has a shell. This is the complete surface. |
| **[Reply MCP](https://github.com/reply-team/reply-mcp)** | A curated tool catalog over `mcp.reply.io` | Your client speaks MCP and has no shell — desktop apps, hosted assistants. |

The skills teach an agent how to perform an SDR operation against Reply: which endpoint, which
scope, in what order, and what Reply's errors mean. The vendor-neutral SDR expertise — the
operation catalogue, playbooks and guardrails those skills map onto — and the runtime skills ship
with [Jason](https://github.com/reply-team/jason-ai), the catalogue under its `skills/business`.
A shell-capable agent can do everything through the CLI alone.

The shortest path that works: install the CLI, `reply auth login`, `reply skills install`, then
talk to your agent in plain words. MCP is optional — add it when your client has no shell.

## Usage

```sh
reply <command> [flags]
reply <command> --help
```

Run `reply --help` for the full command list. Add `--json` to any command for
machine-readable output suitable for scripts.

## Authentication

**You need a Reply.io account.** If you have one, sign in with it. If you don't, `reply auth
login` takes you to the browser, where you can create one and start a free trial — no credit
card. The CLI, the skill packs and the local tooling are free and open source; what a Reply.io
account gives you is the execution: mailboxes, sending, the contact store, the inbox, analytics.

> **Open source, not self-hosted.** The CLI and the skill packs are MIT and yours to fork.
> Execution always runs against Reply.io — the API, the hosted MCP server at `mcp.reply.io`,
> your mailboxes and your data. There is no local mode, and outreach without a Reply.io account
> is not something this toolkit can do.

Log in through your browser with OAuth:

```sh
reply auth login
```

The sign-in page always asks who signs in, even while your browser is still signed in to Reply,
so a profile never ends up signed in as whoever used that browser last.

Or store an API key, read from stdin so it never lands in your shell history:

```sh
reply auth login --with-token
```

A new sign-in, by browser or `--with-token`, checks the profile's pinned team (see
[Teams](#teams)) against the teams the new login can act in, read as `reply team list`
reads them. A pinned team the login isn't in is cleared, as `reply profile unset <profile>
team-id` clears it, and a line on stderr names it; with `--json` the result carries it as
`cleared_team_id`. A pinned team the login is in stays, and nothing is said. If the teams
can't be read (a refusal, a network error, no answer within 20 s), the sign-in is kept, so
is the pin, and a line on stderr says the pin wasn't checked. A team given to the login
itself with `--team-id` or `REPLY_TEAM_ID` isn't stored, so it's never cleared.

Inspect and manage the active credential:

```sh
reply auth status     # who you're signed in as, and how — no secrets shown
reply auth whoami     # verify the stored credential against the API
reply auth logout     # end the sign-in at Reply and remove the stored credential
```

Pass a key for a single command with `--api-key` or the `REPLY_API_KEY`
environment variable; both take precedence over a stored login and are never
written to disk.

An OAuth login refreshes itself when it expires, one `reply` process at a time,
so commands started together don't sign you out. Only a refresh the sign-in
server refuses outright fails with `auth.refresh_failed` (exit 2) and needs a new
`reply auth login`. A refresh that hits a rate limit (`rate_limited`, with
`retry_after`), or a server error, an error page, a timeout or a network error
(`reply.unavailable`), keeps the login and exits 1: run the command again. With
`--json`, the error's `details.refresh` says what the sign-in server answered
(`status`, and `error`, its OAuth error code) or why no answer came (`reason`:
`timeout`, `network`, `unreadable` or `lock_wait`). Tokens are never printed.

`reply auth logout` ends an OAuth login at Reply too: it revokes the stored refresh
token at the sign-in server, then removes the stored credential, so the login can't
be refreshed again from anywhere. If the sign-in server can't be reached, doesn't
answer within 20 s, refuses or redirects, the credential is still removed and a
warning on stderr says the login may still be valid at Reply. With `--json` the
result is `{"logged_out":true,"revoked":true}`, or `"revoked":false` when the logout
couldn't confirm the login ended at Reply; `revoked` is left out when there was
nothing to revoke (a stored API key,
or nothing stored). A logout always acts on the stored credential, whatever
`--api-key` or `REPLY_API_KEY` says, and an API key is never sent to the sign-in
server.

## Profiles

Profiles keep more than one Reply.io account signed in at once — each stores its
own credential. Name them however you like; account emails work well:

```sh
reply profile add alice@reply.io
reply profile use alice@reply.io           # make it the active profile
reply auth login                           # signs in alice@reply.io

reply profile list                         # '*' marks the active profile
reply profile current                      # just the active profile's name
reply --profile bob@reply.io auth whoami   # override for a single command
```

The active profile is resolved as `--profile` → `REPLY_PROFILE` → the profile
set with `profile use` → the built-in default.

Manage profiles after creating them:

```sh
reply profile show                              # inspect the current profile (no secrets)
reply profile show alice@reply.io               # inspect a specific one
reply profile set alice@reply.io --team-id 1045 # edit in place; only what you pass changes
reply profile rename alice@reply.io ally        # also moves the stored credential
reply profile unset ally team-id                # clear a field (authority|api_base|team-id)
reply profile delete ally                       # remove it and its stored credential (-y skips the prompt)
```

`profile set` takes `--team-id`, and `--authority` / `--api-base` for pointing a
profile at a non-production backend. Naming `default` edits the built-in
profile, which is how you pin a team without creating a profile first (a pin
belongs to its profile alone; named profiles don't use `default`'s):

```sh
reply profile set default --team-id 1045
```

`profile show` lists the backend URLs, pinned team, and which authorization
would be used (in priority order: `--api-key` → `REPLY_API_KEY` → stored
credential) — it never prints tokens or keys. `--authority` and `--api-base`
must be `http(s)` URLs.

## Teams

A profile can pin a team (workspace); it's sent as `X-TEAM-ID`, with precedence
`--team-id` → `REPLY_TEAM_ID` → the profile's team. A pin belongs to the profile it
was set on: no other profile sends it, `default`'s included. A new sign-in clears its
profile's pin when the new login isn't in that team (see [Authentication](#authentication)).
The `team` command sees and sets the **current profile's** team:

```sh
reply team list            # teams you can act in (* marks the profile's team)
reply team current         # the profile's pinned team + the effective team (from whoami)
reply team use 1045        # verify 1045 is one of your teams, then pin it on the current profile
reply team clear           # remove the pin
```

If a call needs a team and you're in more than one, the API answers with a
`TEAM_REQUIRED` error listing your teams — run `reply team use <id>` to pin one.

## Working with your Reply account

First-class commands for the operations an agent or an automation performs most. Every command
prints JSON (indented; compact with `--json`) and says what happened in a stable `status`.

| Command | Does |
|---|---|
| `reply sequence list --name -` | every sequence of a name, ignoring case, archived ones included |
| `reply sequence create --name -` | make a draft of a name, holding nobody, with one task step → its id |
| `reply sequence get <id>` | the sequence as Reply holds it |
| `reply sequence contacts <id> [--limit] [--offset]` | one page of its contacts, plus the total |
| `reply sequence stats <id> (--preset … \| --from … --to …)` | its email and LinkedIn counts over a window |
| `reply sequence add-contact <id> <contact> [--start-step N] [--ignore-step-delay]` | put a contact in → `added` / `already_in_sequence` |
| `reply sequence remove-contact <id> <contact>` | take a contact out → `removed` / `not_in_sequence` |
| `reply sequence pause <id>` | → `paused` |
| `reply sequence start <id> [--expect-contacts N]` | → `started` / `already_active` |
| `reply contact-list add-contact <list-id> <contact> [--refuse-opted-out]` | → `added` |
| `reply contact-list create --name - [--shared]` | make an empty list of a name → `created` |
| `reply contact-list get <list-id>` · `reply contact-list delete <list-id>` | the list as Reply holds it · → `deleted` |
| `reply contact-list contacts <list-id> [--live-data-only] [--limit] [--offset]` | one page of the people on a list, oldest first |
| `reply live-data preview (--filters … [--max-per-company N] \| --job-id …) [--wait-seconds N]` | how many people and companies the filters match, and up to ten of them → `done` / `pending` |
| `reply live-data start --filters … --count N [--list-id N]… [--max-per-company N] [--with-phones]` | a search that adds the people it finds and puts them on the lists → `started` |
| `reply live-data get <id>` · `reply live-data list` | a search's status and counts · the team's searches, newest first |
| `reply live-data pause <id>` · `resume <id>` · `delete <id>` | → `paused` · `resumed` / `finished` · `deleted` |
| `reply live-data filter-values <kind> [--search …]` | values Reply suggests for industries, departments, seniorities, locations or job titles |
| `reply contact find --contact -` | the id of the contact under an email or a LinkedIn URL, or null; never creates one |
| `reply contact get <id>` | the contact as Reply holds it |
| `reply contact update (<id> \| <contact>) --fields -` | change some fields and custom fields; null clears one → `updated` |
| `reply contact delete <id>` | → `deleted` |
| `reply contact opt-out <contact>` | → `opted_out` |
| `reply contact send-email <contact> --email-account-id N --message - [--track-links] [--track-opens]` | one email outside any sequence → `sent` |
| `reply contact send-email <contact> --email-account-id N --follows email-<n> --message -` | a follow-up in an earlier direct email's thread, its `{body}` alone → `sent`, with its `reference` |
| `reply contact linkedin-connect <contact> --linkedin-account-id N [--message -]` | a LinkedIn invitation, with or without a note → `sent` / `already_connected` |
| `reply contact linkedin-message …` · `linkedin-inmail …` · `linkedin-voice …` | a LinkedIn message, an InMail, or an AI voice message spoken from a script → `sent` |
| any direct send `… [--send-after <moment>] [--schedule-id N] [--idempotency-key K]` | the send held until a moment, timed by a schedule, under a key of yours → `sent`, with its `reference` and `state` |
| any direct send `… [--use-contact-time-zone \| --no-use-contact-time-zone]` | with `--schedule-id`, the schedule read in the contact's time zone or its own |
| a LinkedIn send `… [--retry-window-minutes N]` | how long Reply keeps trying once the send is due |
| `reply direct-send get <reference>` | a send as Reply holds it: whether it has gone out, when, and why it failed |
| `reply direct-send cancel <reference>` | stop a send that has not gone out yet → `state` `cancelled` |
| `reply inbox list (--contact-id \| --sequence-id) [--source] [--channel] [--category-id] [--since]` | one page of threads |
| `reply inbox changes [--cursor … \| --since …] [--top N]` | one page of the inbox feed, read forward by cursor |
| `reply inbox get <thread-id>` | a thread with its subject, and one page of its messages |
| `reply inbox reply <thread-id> --message -` | reply in the thread, on its own channel → `sent` |
| `reply inbox categories` | the categories a thread can be filed under |
| `reply inbox categorize <thread-id> (--category-id N \| --clear)` | → `categorized` / `cleared` |
| `reply inbox mark-read <thread-id>` · `reply inbox mark-unread <thread-id>` | → `read` / `unread` |
| `reply account list [--channel email\|linkedin]` | the email and LinkedIn accounts a send can go from, whose each is, and the state of each |
| `reply schedule list` | the sending schedules the account can use, each with its time zone and its windows by weekday |
| `reply account connect --channel email --provider gmail\|office365 [--name N]` · `--channel linkedin --name N` | a link that connects one new account, for the person who signs in to open → `link`, `expires_at`, `pending_id` |
| `reply account reconnect <id> --channel email\|linkedin` | a link that reconnects an account that lost its connection → `link` |
| `reply account pending [--channel email\|linkedin]` | the connection links made and not used yet, without the links |
| `reply account limits <id> --channel email\|linkedin [--daily N] [--set …]` | read an account's sending limits, or change some of them |
| `reply account pause <id> --channel linkedin` · `resume <id> --channel linkedin` | → `inactive` / `active`, toggled only when it is not already so |
| `reply account unblock <id>` | let a mailbox its provider stopped from sending pick its sequences back up → `unblocked` |
| `reply account delete <id> --channel email\|linkedin --yes [--force]` | → `deleted`; without `--yes` nothing is sent |

`<contact>` is exactly one of `--contact <json>|@file|-`, `--email <address>` (with `--first-name`,
`--last-name`, `--company`, `--title`), or `--contact-id <id>`. The JSON takes the same fields
(`email`, `first_name`, …) plus `linkedin_url`, with an email, a LinkedIn URL or both, and `-` reads
it from stdin, which keeps personal data out of the argument list:

```sh
echo '{"email":"ann@example.com","first_name":"Ann"}' | reply sequence add-contact 123 --contact -
echo '{"linkedin_url":"https://www.linkedin.com/in/ann-example","first_name":"Ann"}' | reply contact opt-out --contact -
```

The two `add-contact` commands always import a contact given by email, and Reply refuses an import
without a first name, even for a contact it already holds; a contact given only by LinkedIn URL is
looked up first and imported only when Reply holds nobody under it. `contact opt-out`, `contact
update` and the direct sends look first and import only someone Reply doesn't hold yet, so only then
is a first name needed, and a direct send sends only to a contact it created (below); `sequence
remove-contact` never imports. Each of these except `sequence remove-contact` answers the
`contact_id` it acted on and `contact_created`, so a caller can keep the id. A send looks the person
up by every address it was given, the one it reaches them at first (the email for `contact send-email`,
the LinkedIn URL for the LinkedIn sends), then the other when there is one. Otherwise a contact is
looked up by its email, and one with only a LinkedIn URL by that; an import is matched by the email
when there is one.

A direct send given a person's fields sends only to a contact it creates. When a lookup by any address
it was given finds a contact, or its import matches one Reply already holds (by the email, say, or a teammate's), nothing
is sent: the answer is `contact.already_held` (exit 1) with that contact's id in `ids.contact_id`.
Read that contact first with `reply contact get`, its opt-out included, and send to it with
`--contact-id` if it is the one to reach. Reply does not refuse a direct send to a contact it holds
as opted out, so a send never reaches a contact Reply already held without that read. A LinkedIn
send needs a `linkedin_url` in `--contact` (or `--contact-id`): `--email` alone is refused. On a send,
`contact_created` is kept for consistency with the add commands: given a person's fields it is always `true`,
and with `--contact-id` it is always `false`; in both cases a successful answer says the send was made.

The lookup is Reply's exact
one: an email matches ignoring case, and a LinkedIn URL is matched by its lowercased slug — on
linkedin.com the path's case does not count, nor the scheme's or host's, a default port, one trailing
slash or a fragment, while `www` and the query do. Reply is asked for a LinkedIn URL in that form
first, then as given, and the CLI stores a LinkedIn URL by its lowercased slug when it imports a
contact or runs `contact update`.

The commands that carry a person's or a sequence's text in a field of their own read it from stdin
only, and refuse it on the argument list: `contact find --contact -` (`{email}` or
`{linkedin_url}`), `contact update --fields -` (`{first_name, last_name, company, title,
linkedin_url, custom_fields: [{name, value}]}`, where a field left out stays as it is and `null`
clears one), and `sequence list|create --name -` (`{name}`):

```sh
echo '{"title":"CTO","custom_fields":[{"name":"leadSource","value":"Event"}]}' | reply contact update 456 --fields -
echo '{"name":"Q4 outreach"}' | reply sequence list --name -
```

`contact update` refuses a custom field the account has none of, `contact.field_not_found`, before
it changes or imports anything. Given the contact by its flags rather than its id, it changes only
what `--fields` names: the contact's own fields find the contact, or import it, and never change one
Reply already holds.

When `--contact -` and the command's own input (`--message -` or `--fields -`) both read stdin, it
holds one object with each under its flag's name, so neither the person nor the text ever sits in
the argument list:

```sh
echo '{"contact":{"email":"ann@example.com","first_name":"Ann"},"fields":{"title":"CTO"}}' | reply contact update --contact - --fields -
echo '{"contact":{"linkedin_url":"https://www.linkedin.com/in/ann-example","first_name":"Ann"},"message":{"body":"Thanks for connecting, Ann."}}' | reply contact linkedin-message --contact - --linkedin-account-id 34 --message -
```

`inbox reply` takes its message, `{body, reply_to_message_id}`, from stdin only, and refuses it on
the argument list. The reply goes to the thread's contact from the account that owns the thread;
`reply_to_message_id` (email threads only) names the message it answers:

```sh
echo '{"body":"Thanks, Tuesday works."}' | reply inbox reply 9876 --message -
```

The direct sends reach a contact outside any sequence, from an account you name: `contact
send-email` (`{subject, body}`, the body HTML), `contact linkedin-connect` (`{note}`, or no
`--message` for an invitation without one), `contact linkedin-message` (`{body}`), `contact
linkedin-inmail` (`{subject, body}`) and `contact linkedin-voice` (`{script}`, which Reply speaks in
the LinkedIn account's voice). Each reads its text from stdin only and refuses it on the argument
list. `reply account list` gives the ids to send from, each account's status (`active`, `inactive`,
`disconnected` or `other`) and Reply's own word for it. In a team that shares its accounts the list
holds teammates' accounts too, and `owner_user_id` says whose each one is. Without `--channel` both
lists are read, and one the plan or role does not include fails the whole command; `--channel email`
or `--channel linkedin` reads one alone:

```sh
echo '{"subject":"Quick question","body":"<p>Hi Ann, does Tuesday work?</p>"}' | reply contact send-email --contact-id 456 --email-account-id 12 --message -
echo '{"body":"Thanks for connecting, Ann."}' | reply contact linkedin-message --contact-id 456 --linkedin-account-id 34 --message -
```

A LinkedIn send answers Reply's activity id and its `sentAtUtc` as Reply gives it; a direct email
answers no time, so its `sent_at` is null, and the CLI never puts its own clock in either. The
lengths Reply publishes (a LinkedIn message's 8000 characters, an InMail's 200 and 1900, a script's
1000) are refused before anything is sent. Reply reads `{{…}}` in a LinkedIn text as its template
variables, and refuses one it cannot fill with `linkedin.missing_variables`.

`contact send-email` tracks neither links nor opens unless `--track-links` or `--track-opens` asks
it to. An email Reply sends within the request adds `rendered_subject` and `rendered_body`, the text
as Reply filled it in, when Reply gives them; a send held for later has neither. A template variable
Reply cannot fill is `contact.missing_variables`, with the names under the error's
`details.missing_variables` when Reply lists them, and a template Reply cannot render is
`contact.rendering_failed`, with Reply's message as its `detail`. Neither sends anything:

```sh
# {"error":{"code":"contact.missing_variables",…,"details":{"missing_variables":["FirstName","Company"]}}}
```

Reply holds a direct email to the mailbox's limits. `email.limit_reached` (`429`) is one of them
reached, with `details.limit` saying which: `daily`, the mailbox's day, which Reply counts in UTC,
or `active_contacts`, the contacts the account may email in its billing period. A send for later is
also refused `daily` when the day it is due already holds as many sends as the mailbox's limit.
`retry_after` passes on Reply's `Retry-After`, the seconds until the limit clears, and the CLI never
repeats the send itself. `email.sending_disabled` (`403`) is a mailbox or team that cannot send
direct emails now: the mailbox's daily limit is 0, or the team's plan does not send; no wait clears
it. Neither sends anything, and `reply_code` keeps Reply's own code, as on every refusal:

```sh
# {"error":{"status":429,"code":"email.limit_reached",…,"reply_code":"contact.dailyLimitReached","retry_after":43200,"details":{"limit":"daily"}}}
```

`contact send-email --follows <reference>` sends the email as a follow-up in the thread of an earlier
direct email, named by the `reference` that send answered: `email-<n>`, `n` from 1 with no leading
zero; any other form is refused before any call (`usage.reference`). The follow-up goes under its
thread's subject, so its message is `{body}` alone, and one carrying a `subject` is refused
(`usage.message`, exit 2). It goes to the contact and from the mailbox of the email it follows, takes
every other flag of a plain send, and its answer always carries Reply's `reference`. Reply refuses it,
and nothing is sent, when that email is none this account can see (`follows.not_found`) or a
teammate's this user may not act for (`follows.not_owned`), went to another contact or goes from
another mailbox (`follows.other_contact`, `follows.other_mailbox`), was cancelled or failed for good
(`follows.never_sent`), has not gone out yet while the follow-up would go at once (`follows.not_sent`:
give it a later `--send-after` or a `--schedule-id`), is due no earlier than the follow-up's
`--send-after` (`follows.too_early`), or went out but can no longer be found (`follows.not_placed`).
A Reply without follow-ups answers the route with a `404` and no code of its own: that is
`follows.not_available`, and nothing else is tried in its place.

```sh
echo '{"body":"<p>Hi Ann, just bringing this back up.</p>"}' | reply contact send-email --contact-id 456 --email-account-id 12 --follows email-1001 --message - --send-after 2026-11-06T14:00:00Z
# {"status":"sent",…,"reference":"email-1002","send_after":"2026-11-06T14:00:00Z","state":"queued"}
```

Every direct send also takes `--send-after <moment>`, `--schedule-id <id>` and
`--idempotency-key <key>`. Reply holds the send until the moment, given with its offset
(`2026-11-03T14:00:00Z`, `2026-11-03T16:00:00+02:00`) and sent to Reply in UTC; a moment without an
offset is refused (`usage.date`). `--schedule-id` names the sending schedule Reply times the send by
(see `reply schedule list`). The answer then adds Reply's `reference`, `send_after` and `state`,
each only when Reply gives it. `status: "sent"` means Reply took the send, and `state`, when
present, says whether it has gone out: `queued`, `waitingForSchedule` or `sending` is not yet, then
`sent`, `failed` or `cancelled`. `reply direct-send get <reference>` reads the send later, and
`reply direct-send cancel <reference>` stops one that has not gone out. The reference is Reply's,
`email-<n>`, `linkedin-<n>` or `linkedin-scheduled-<n>` (a LinkedIn send held for later keeps that
one for its whole life), the form Reply's route takes: a reference of any other form is refused
before any call (`usage.reference`, exit 2), and nothing else is read from it. An answer without
`state` comes from a Reply that does not know these flags yet: it sent at once, as without them.

A send timed by `--schedule-id` may answer `state` `waitingForSchedule`: Reply holds it for the
schedule's next opening, so `send_after` is left out, and `estimated_send_at` is when Reply expects
to send it, an ISO-8601 UTC moment; Reply sends it within about 10 minutes of that moment. Reply
sets `estimated_send_at` in `waitingForSchedule` only and gives it null in every other state; it is
null in `waitingForSchedule` too when the schedule does not open within 30 days of the moment the
send waits from: its `--send-after`, or when Reply took it. It is added only when Reply gives it.

Every direct send also takes `--use-contact-time-zone` / `--no-use-contact-time-zone`, and the four
LinkedIn sends take `--retry-window-minutes <n>` as well; `contact send-email` does not take the
retry window. `--use-contact-time-zone` reads the schedule's windows in the contact's time zone and
`--no-use-contact-time-zone` in the schedule's own; with neither, the schedule's own setting holds.
`--retry-window-minutes` is how long Reply keeps trying to send once the send is due, 1 to 4320
minutes (Reply's default is 90); a number outside that is refused before any call (`usage.range`).
Reply takes the time zone only with `--schedule-id` and the retry window only for a send made
later, and answers them otherwise with `reply.invalid_request`. A Reply that knows direct sends but
not yet the LinkedIn scheduler answers `--schedule-id` or `--use-contact-time-zone` on a LinkedIn
send with `errors[]` naming the field (`reply.invalid_request`), and one that knows neither sends at
once, as without them.

Reply refuses a send it cannot time when it takes it, and nothing is sent. A `--schedule-id`
naming no schedule this account can read is `schedule.not_found`, a schedule with no active day
that has a time range, so it never opens, is `schedule.no_slot`, and a contact without the time
zone `--use-contact-time-zone` reads the schedule in is `contact.time_zone_missing`. The codes are
the same on an email and on a LinkedIn send; `reply_code` keeps the one Reply gave.

```sh
echo '{"body":"Following up on my note."}' | reply contact linkedin-message --contact-id 456 --linkedin-account-id 34 --message - --schedule-id 41 --use-contact-time-zone --retry-window-minutes 120
# {"status":"sent",…,"activity_id":null,"sent_at":null,"reference":"linkedin-scheduled-77","state":"waitingForSchedule","estimated_send_at":"2026-11-04T09:00:00Z"}
```

`--idempotency-key` goes to Reply as the `Idempotency-Key` header, never in the body. A Reply that
knows the header answers a repeat with the same key with the send the key first made; while that
one is still being made the answer is `idempotency_key.in_use`, and the same key on a different
send is `idempotency_key.reused`. Neither sends anything. A repeat of a send given a person's
fields (`--contact -`) answers `contact.already_held` first, since the first one created the
contact: that is safe too, as nothing is sent twice. `idempotency_key.reused` names the send the
key was first taken for under the error's `details`: its `reference`, `state` and `send_after`,
each only when Reply gives it. Any other refusal of a send Reply already holds, an email that
failed after Reply made its row for example, names that send the same way, beside the refusal's
own details such as `missing_variables`; its code is the refusal's own. A key is 1 to 255
printable ASCII characters; a space inside is kept, and one at either end is refused
(`usage.idempotency_key`), since a header loses it on the way out.

```sh
echo '{"body":"Following up on my note."}' | reply contact linkedin-message --contact-id 456 --linkedin-account-id 34 --message - --send-after 2026-11-03T14:00:00Z --idempotency-key follow-up-456-1
# {"status":"sent",…,"reference":"linkedin-1042","send_after":"2026-11-03T14:00:00Z","state":"queued"}
reply direct-send get linkedin-1042
reply direct-send cancel linkedin-1042
```

Both answer the send under the CLI's names, each null when Reply gives none: `reference`, `channel`,
`contact_id`, `state`, `send_after`, `sent_at`, `message_id`, `failure_reason` and `cancelled_at`.
`failure_code`, `missing_variables`, `rendered_subject` and `rendered_body` are added only when
Reply gives them, and so are `bounced`, `bounce_type` and `bounced_at`: whether a bounce came back
for the email after it went out (false until one does, and always false for LinkedIn), Reply's own
word for the kind of the latest bounce as given (`hard`, `soft`, `mailboxFull`, `unknown`, …), and
when it came. Reply leaves `bounce_type` and `bounced_at` null while `bounced` is false, and
`bounced_at` null when the bounce carried no date; the CLI passes on what Reply gives and checks
neither. So is `estimated_send_at`, read the same way as on the send but as of the read: set in
`waitingForSchedule` only and null in every other state, and null there too when the schedule does
not open within 30 days counted from `--send-after`, or from now once that has passed.
`failure_reason` is a sentence for a person and never parsed; `failure_code` is Reply's code for the
failure, the one to branch on. A failed send may carry no `failure_code`: it is then null, and
`failure_reason` is all Reply says of it. `follows` is added only when Reply gives it: the reference
of the email a follow-up went in the thread of, or null for a send that follows none. A follow-up
that failed may carry the `failure_code` `contact.followedSendNotSent` (that email had not gone out
when the follow-up was due), `contact.followedSendNeverSent` (it was cancelled or failed for good) or
`contact.followUpNotPlaced` (Reply could not find it to answer in its thread), passed on as given.
`direct-send cancel` of a send already cancelled answers
it again. A send already gone out, failed or going out is `direct_send.already_sent`,
`direct_send.already_failed` or `direct_send.already_sending`; the last is a LinkedIn send made for
later that Reply is handing to the account's queue or that waits or runs there, even while
`direct-send get` still reads it `queued`. A reference Reply has no send for, a send of another team
included, is `direct_send.not_found`, and an email send made by a teammate this user may not act for
is `direct_send.not_owned`, to a read and a cancel alike. A `503` that Reply answers with
`directSend.cancelNotConfirmed` is `direct_send.cancel_not_confirmed` (exit 1): Reply could not
confirm the cancel, and says the send is still queued or waiting for its schedule, so run the cancel
again, as Reply asks; `retry_after` carries Reply's `Retry-After` when it sends one. Any other `5xx`
to a cancel stays `outcome.unknown` (exit 3).

`reply inbox changes` reads the inbox feed forward. Each page holds the threads whose latest message,
inbound or outbound, changed, oldest first and as Reply gives them, with `has_more` and a `cursor`.
Start with `--since <moment>` (inclusive, at most 30 days ago) or with neither flag, which reads the
last 30 days, then pass the answered cursor back with `--cursor` while `has_more` is true. Loop on
`has_more`, not on the number of items: an empty page still carries a cursor, and when `has_more` is
false that cursor is where the next read starts. A cursor or a `--since` older than the 30 days the
feed keeps is `inbox.cursor_expired`: start again with `--since`. A cursor Reply will not read
otherwise, unreadable or ahead of its clock, is `inbox.cursor_refused`, with `cursor` in
`details.fields`; start again the same way.

```sh
reply inbox changes --since 2026-11-01T00:00:00Z --json
# {"items":[{"threadId":9876,"contactId":456,"channel":"email","lastActivityDate":"2026-11-03T14:02:11Z",…}],
#   "has_more":true,"cursor":"AQjfObhYHZgAAADjVg"}
reply inbox changes --cursor AQjfObhYHZgAAADjVg --json
```

A Reply that does not have `direct-send get`, `direct-send cancel` or the feed yet answers
`reply.refused` with status 404 and no `reply_code`. A reference of any other form never leaves the
CLI, so on the two `direct-send` commands that 404 means this Reply has no such route.

`reply schedule list` gives every sending schedule the account can use, in one answer and in the
order Reply gives them: its `time_zone_id` as Reply holds it, a Windows time zone identifier such as
`Eastern Standard Time`, whether it reads its windows in each recipient's own time zone, whether it
skips holidays, whether it is your default, and its windows, one entry for each day Reply holds, in
Reply's order, each day's `week_day` in lower case and each time of day as `HH:MM`.
`follow_up_timings` are the windows of the later steps, used when `use_follow_up_schedule` is true,
and `reply_status` is Reply's own word for how the schedule is used: `unknown`,
`inCampaignTemplate`, `inCurrentUserSequence`, `inTeamMemberSequence`, `isDefaultForCurrentUser` or
`isDefaultForTeamMember`, only the first of them that holds:

```sh
reply schedule list --json
# {"items":[{"id":41,"name":"Business hours","time_zone_id":"Eastern Standard Time","use_recipient_time_zone":false,
#   "exclude_holidays":true,"is_default":true,"main_timings":[{"week_day":"monday","active":true,
#   "ranges":[{"from":"09:00","to":"17:00"}]}, …],"use_follow_up_schedule":false,"follow_up_timings":[],
#   "reply_status":"isDefaultForCurrentUser"}]}
```

Live Data finds people Reply does not hold yet. `reply live-data preview` sizes an audience before
anything is spent: how many people and companies the filters match, and up to ten of them. Nothing is
saved or charged. Reply works a preview out as a background job, which the command reads every two
seconds for up to `--wait-seconds` (default 120). Reading it needs the key's `other:read` scope. When
the wait runs out first the answer is `pending` with the `job_id`, and `--job-id` goes on waiting.
The filters are Reply's own object, as the API documents it, passed on untouched; the
`filter-values` lists are suggestions, not a vocabulary Reply checks.

A search adds the people it finds as contacts and puts them on the lists named, so make a list first
and read the people off it:

```sh
echo '{"name":"Audience 12"}' | reply contact-list create --name - --json
# {"status":"created","list_id":77,"name":"Audience 12","is_shared":false}
echo '{"jobTitles":[{"value":"CTO","type":"include"}]}' | reply live-data start --filters - --count 25 --list-id 77 --json
# {"status":"started","search_id":901}
reply live-data get 901 --json                                  # status, contactsFound, usedCredits, lists
reply contact-list contacts 77 --limit 1000 --offset 0 --json   # the people found so far, oldest first
```

`contact-list contacts` reads oldest first by the date a contact was added, equal dates by contact id,
highest first, an order that holds from page to page. A search adds each batch at the end of it, so for a
list one search fills, the number of people already read is a cursor that only moves forward: pass it
as `--offset`. A person Reply already holds is skipped by the search, not put on the list.

Reply refuses a start (`live_data.search_in_progress`) while an unfinished search of the same team has
the same filters, running or paused; the lists, the count, people per company and phones don't count,
and searches with different filters run side by side. That refusal holds only while the first search
is unfinished: one that already finished or was deleted no longer blocks, so after exit 3 a second
`live-data start` may start, and charge for, a second search. Look in `live-data list` first, where a
search shows its lists. A `--list-id` the account does not have or cannot reach is `contact-list.not_found`,
and nothing starts. `pause` applies to a running
search, `resume` to a paused one (`live_data.invalid_status` otherwise, Reply's detail naming the
status), and a resume without the credits for one contact is `live_data.insufficient_credits`. A
search paused by the plan's contact limit stays paused while its owner has no room for another
contact: that resume is `live_data.contact_limit_reached`. A resume answers `finished`, with Reply's `search_status`,
when the search already had everything it was asked for.
`live_data.service_failed` is Reply's search service failing: nothing changed, and the call can be
made again. Read a search's final counts before `live-data delete`: a deleted search answers
`live_data.not_found`. The contacts it added stay.

`inbox reply`, `sequence create`, `live-data start` and the five direct sends are the work commands that
are not safe to re-run. On exit 3 (outcome unknown) a reply or a send may already have gone, and running
it again may send it twice, unless the hint says nothing was sent; a search may already have started
(above). A direct send's exit 3 comes from a lost
answer, a 5xx, or a 400 to the send whose JSON carries neither a `code` nor `errors[]`, which is
Reply failing while it made the send. On a LinkedIn send, a 400 `directLinkedIn.unknown` is the
same: Reply failed while making the send or could not map the provider's answer, and its code is
kept in `reply_code`. A 400 with `errors[]` is `reply.invalid_request` and sent
nothing. A send whose contact's import lost its answer was never made, and its hint says so; run
again, it answers `contact.already_held` if that import did create the contact. An `--idempotency-key` does not change this: a Reply that does not know the
header yet would make the send again.
For `inbox reply`, read the thread with `reply inbox get` before trying again. For
`sequence create`, Reply allows two sequences of one name, so after exit 3 look the name up with
`sequence list --name -` first. Every other work command can simply be run again; a `contact delete`
repeated after its first one took effect answers `contact.not_found`.

**Connecting accounts.** `account connect` and `account reconnect` print a link for the person who
signs in to the account: they open it in a browser and sign in on Google's, Microsoft's or LinkedIn's
own page, so no password passes through the CLI. The link is a credential for whoever holds it. It is
printed once, in the stdout field `link`, and never on stderr, in a `--verbose` trace (where it reads
`<link redacted>`), in an error or in a log. A connection link connects one account, works once and
expires, and the attempt is listed by `account pending` until the person finishes; then the account
is in `account list`. An email link needs `--provider`; a reconnect takes the provider from the
mailbox, and the person must sign in with the same address. A LinkedIn connect needs `--name`, which
Reply lists the pending account under.

A Reply without one-mailbox email links answers that route with a 404 and no code. `account
connect`, `account reconnect` and `account pending` then refuse with `email_link.not_available`
(exit 1), print nothing and offer nothing else. `"link_kind"` is always `"connection_link"`, and
`account pending` always answers `"supported":true` with `"unsupported_channels":[]`; the fields are
kept for callers that read them. `--allow-shared-page`, which printed the account user's hosted
mailbox page on such a Reply, is deprecated: it is still accepted, does nothing and is hidden from
the help, and a later release removes it. So is `--provider` on `account reconnect`.

```sh
reply account connect --channel email --provider gmail --name "Sales mailbox"
reply account connect --channel linkedin --name "Dana Example"
reply account reconnect 34 --channel linkedin
reply account pending
```

`account limits` prints the limits in Reply's names: an email account's `safety` section, which
`--daily` and `--set '{"minSendingDelaySeconds":90}'` change, and a LinkedIn account's `limits`,
which `--set` changes as Reply's limits update does. `account pause` and `account resume` act on a
LinkedIn account; Reply's only call flips the state, so it is read first and left alone when it is
already the one asked for. The flip turns an enabled account off and any other on, so `pause` flips
only an enabled account and `resume` only a disabled one. An account at its daily limit is active:
`resume` leaves it alone, and `pause` refuses it with `account.pause_unavailable` before any write. A
state the CLI does not know is refused with `account.status_unknown`, also before any write. Reply
has no way to pause a mailbox through its API. `account delete`
needs `--yes`, and `--force` deletes a LinkedIn account sequences still use. Reply's refusals come
under the CLI's codes, as every work command's do (`linkedin.account_in_use`, `email_account.not_found`,
`linkedin.invalid_cookie`), with Reply's own code in `reply_code`. After exit 3 from `account connect` or `account reconnect`, read
`account pending` before running it again: a link may already have been made.

**Errors.** With `--json`, a failure is one line on stderr:
`{"error":{"code":"contact.opted_out","title":…,"status":…,"reply_code":…,"ids":{…}}}`. `ids` is
whatever the command learned before failing, for example the id of a contact it created before
Reply refused the add. `reply.invalid_request` means Reply didn't accept a field as given;
`details.fields` names the fields, never their values. Each command's `--help` lists its error codes.

**Exit codes.** `0` done · `1` failed, and the main effect did not happen · `2` usage error, nothing
sent · `3` **outcome unknown**: a write may have happened and no answer came back. Re-running the
same command is safe, except `inbox reply`, `sequence create`, `live-data start` and the direct sends (above): each of
the others checks or relies on Reply's own state rather than repeating an effect blindly.

**Retries.** Reads are retried on errors. A write is retried only when it can't have reached Reply:
the connection was never made, or a `429` asked to wait 3 seconds or less. A longer `429` comes back
as `rate_limited` with `retry_after`. A `429` that names a `reference` or says a daily, weekly or
active contacts limit was reached is never resent, whatever it asks to wait: Reply may have
recorded the attempt, and a repeat would record another. Each comes back at once as the refusal it
is.

## Raw API access

`reply api` is a raw, authenticated passthrough to any v3 endpoint — the
agent/CI escape hatch. See the
[Reply API reference](https://docs.reply.io/api-reference/introduction) for the
full surface.

Use the path exactly as it appears in the docs (starting with `/v3`); the query
string goes in the path. The request URL is literally `api_base + path`, and the
profile stores the host **without** `/v3`, so the call's URL matches the docs. A
`--body` switches the method to POST (it also accepts `@file` or `-` for stdin).

`--form` sends a `multipart/form-data` body to an endpoint that takes one, such
as an upload, one part per `--form`, in the order given and under the name you
give it: the field names in the endpoint's docs. `--form name=@path` is a file
part, carrying the file's bytes as they are on disk, its name, and a content type
from its extension (`image/png`, `image/jpeg`, `image/gif`, `image/webp`,
`application/pdf`, `text/plain` for `.txt` and `.log`, `text/markdown` for `.md`,
`application/json` for `.json` and `.har`, `application/x-ndjson` for `.jsonl`,
`text/csv`, `application/zip`; `application/octet-stream` for any other).
Everything after `=@` is the path, as typed. `--form name=value` is a text part;
the value is everything after the first `=`, may be empty, and can't start with
`@`, which always means a file. A name can be given more than once, for two files
under one name. A form is a POST too unless `--method` names another, and it is
the whole body, so it can't go with `--body` or with `GET`. A field with no `=` or
no name, and a file that is missing, can't be read or is a directory, are usage
errors (exit 2) before anything is sent; so is `@-`, since a file is never read
from stdin. The size limit is the endpoint's.

`--header 'Name: value'` adds a request header, and can be given again for more,
with `--body`, with `--form` or with neither: for example the `Idempotency-Key`
that the docs of a create such as `POST /v3/sequences` describe. The value is
everything after the first colon, with the spaces around it dropped. A line with
no colon, a name HTTP doesn't allow, a value with a line break or with anything
but printable ASCII, spaces and tabs, and the same name twice (in any case) are
usage errors (exit 2) before anything is sent; the error names the header, never
its value.
So is a header the CLI sets itself, which is never replaced or sent twice:
`Authorization` (from the credential), `User-Agent` (the CLI's own;
`REPLY_CLIENT` adds your client's name), `Content-Type` (from the body),
`X-TEAM-ID`, `X-USER-ID` and `X-User-Email` (from `--team-id`, `--user-id` and
`--user-email`). So, too, are the HTTP connection's own headers, `Host`,
`Content-Length`, `Transfer-Encoding`, `Connection`, `Keep-Alive`, `Upgrade` and
`Expect`, which Node's `fetch` either rewrites or fails on.

```sh
reply api /v3/whoami                          # your identity + team
reply api /v3/sequences                       # list sequences
reply api /v3/contacts --pretty               # list contacts, indented
reply api /v3/sequences/12345                 # one sequence by id
reply api /v3/contacts --body @contact.json   # create a contact (POST; body schema per the docs)
echo '<json>' | reply api /v3/contacts --body -   # body from stdin
reply api /v3/support/requests/CS-1234/attachments --form file=@shot.png   # add a file to a support request
reply api /v3/voices --form audioFile=@sample.mp3 --form 'name=Sales voice' --form languageCode=en   # a file and two texts
reply api /v3/sequences --body @sequence.json --header 'Idempotency-Key: 3f9c1e'   # a create safe to repeat
reply api /v3/whoami --verbose                # full request/response on stderr
```

It prints `{ "code": <status>, "data": <body> }` and exits non-zero on HTTP
`>= 400`. On a team/user-resolution conflict it adds a short fix-it hint on
stderr. Add `--verbose` for a full request/response trace on stderr with
credentials redacted; stdout stays the plain JSON, so pipes keep working. The
trace shows each part of a form on a line of its own, a file by its name, file
name, content type and size, a text by its name and size, never a file's bytes or
a text's value. A header given with `--header` shows as the others do, except that
a header whose name carries a credential is hidden, sent or answered: `Cookie`,
`Set-Cookie`, `Proxy-Authorization`, or a name with `api-key`, `api_key`,
`apikey`, `token`, `secret` or `password` in it.

A write through `reply api` (POST, PUT, PATCH, DELETE) is never resent on a 5xx or on a
connection that broke after sending. That last case exits 3: the write may have happened. `reply api`
goes by the method alone, so this includes a POST that only reads, such as the `…/filter` calls; run
it again yourself if it failed. A `429` is waited out only when `Retry-After` asks for 3 seconds or
less; a longer one is printed as the `429` it is, and so is one whose body names a `reference` or a
daily, weekly or active contacts limit. A form is a write like any other, and when it is sent
again (it never connected, or met a short `429`) every part goes again whole.

### Windows: Git Bash rewrites the path

Under Git Bash / MSYS, `reply api /v3/whoami` never reaches the CLI as you typed
it — MSYS converts a leading-slash argument into a Windows path, so the request
would go to `https://api.reply.io/C:/Program Files/Git/v3/whoami`. **Quoting does
not help**: quotes are removed before the conversion. Either of these does:

```sh
reply api //v3/whoami                     # a doubled leading slash survives
MSYS_NO_PATHCONV=1 reply api /v3/whoami   # or turn the conversion off
```

The CLI refuses such a path instead of sending it, and exits `2` (usage) rather
than `1`, so a mangled path can never be mistaken for an endpoint that does not
exist. PowerShell, cmd, macOS and Linux are unaffected.

## Skills

The Reply skills ship inside this package as one pack, `reply-adapter` (alias
`adapter`), at the CLI's own version: `reply-api`, `reply-auth`, `reply-cli`,
`reply-mcp` and `reply-operations-mapping`. One command copies them into every
AI assistant on your machine, from the installed package, with no download:

```sh
reply skills install
```

```
✓ detected Claude Code, Codex
✓ Claude Code · reply-adapter installed
✓ Codex       · reply-adapter installed
Start a new session in each assistant so the skills load.
```

```sh
reply skills install --agent codex        # only this assistant
reply skills install --project            # into this repository, not your home
```

Then manage them:

```sh
reply skills list             # what's installed where, and at which version
reply skills update           # bring the installed skills to the version of this CLI
reply skills remove           # remove everything this CLI installed
```

The skills move with the CLI: after `reply install` brings a newer CLI,
`reply skills update` copies its skills over the old ones. Every assistant
receives the skills as files. Add `--json` for a machine-readable report, and
`--dry-run` to see the plan without changing anything.

An earlier version of this CLI installed three packs, and installed them on
Claude Code and Codex through the assistant's own plugin CLI. `install` and
`update` now replace the old `reply-adapter` plugin with the copied
files, removing that plugin through the assistant's own CLI, and say so; the
two other plugins, and copies of the two other packs, stay installed, and the
report names them. `list` and
`remove` still find what an earlier version installed, under the old pack
names too.

| Assistant | How it receives the skills | Skills path | Paths verified | To take effect |
|---|---|---|---|---|
| Claude Code | copied files | `~/.claude/skills`, or `.claude/skills` with `--project` | yes | start a new session |
| Codex | copied files | `~/.agents/skills`, or `.agents/skills` with `--project` | yes | start a new session |
| Cursor | copied files | `~/.cursor/skills`, or `.agents/skills` with `--project` | Cursor 3.14.27, cursor-agent 2026.08.04-aaa8809 | a new session (a new chat) |
| Windsurf (ships as Devin) | copied files | `~/.codeium/windsurf/skills`, or `.windsurf/skills` with `--project` | Devin 3.6.27, devin CLI 3000.3.27 | a new session (the next `devin` run) |
| Antigravity | copied files | `~/.gemini/config/skills`, or `.agents/skills` with `--project` | Antigravity 2.0.1 | nothing — it re-reads its skills every turn, including in a conversation already open |
| GitHub Copilot | copied files | `~/.copilot/skills`, or `.agents/skills` with `--project` | Copilot CLI 1.0.80 | a new session, or `/skills reload` in the open one |

The project directories overlap in a way the rows above do not show: Windsurf
also reads `.agents/skills`, which is where `--project` puts things for Cursor,
Codex, Antigravity and GitHub Copilot. A project-scope install aimed at one of
them therefore makes those skills visible in the others, and removing them for
one changes what the others see. Use user scope when you want a host's skills to
itself. GitHub Copilot reads two further repository directories, `.claude/skills`
and `.github/skills`; `--project` for Claude Code writes `.claude/skills`, so a
project-scope install for Claude Code is visible to GitHub Copilot in that
repository too.

Every assistant in the table has been verified against the version named. A host
added later may arrive with its skills directory taken from the vendor's
documentation alone; until someone confirms it by installing and using a skill,
the report marks that host `(paths not yet verified)` and `--json` carries
`"verified": false`. Cursor and Windsurf were verified with reply-cli 0.5.1,
Antigravity and GitHub Copilot with the release that adds them.

GitHub Copilot is two products over one directory: the `copilot` CLI and the
VS Code agent host, which ships `~/.copilot/skills` among the defaults of its
`chat.agentSkillsLocations` setting — alongside `~/.claude/skills` and
`~/.agents/skills`, user directories the CLI itself does not read and where this
command puts the skills for Claude Code and Codex, so VS Code sees those too.
The CLI is what the row above was verified against. VS Code scans those directories once per window and does not watch them,
so an install made while it is open needs `Developer: Reload Window` rather than
just a new chat.

Antigravity is the one host that needs nothing to pick up new skills — it
re-reads them every turn, so an install lands in a conversation you already have
open.

Installing skills is not the same as connecting Reply: `reply-adapter` needs a
Reply.io login (`reply auth login`) to actually do anything.

## Environment variables

| Variable | Description |
|----------|-------------|
| `REPLY_API_KEY` | API key used as the credential for the current invocation |
| `REPLY_PROFILE` | Profile to use (same as `--profile`) |
| `REPLY_TEAM_ID` | Team/workspace id sent as `X-TEAM-ID` (same as `--team-id`) |
| `REPLY_CONFIG_DIR` | Config directory (default `~/.config/reply`; `%APPDATA%\reply` on Windows) |
| `REPLY_NO_UPDATE_CHECK` | Set to `1` to never check whether a newer release exists |
| `REPLY_CLIENT` | The program running the CLI, as `<name>/<version>`, put before `reply-cli/<version>` in the User-Agent |

`REPLY_CLIENT` lets a program that runs the CLI for you say so on every request
to Reply: with `REPLY_CLIENT=jason-harness/0.22.0` the User-Agent is
`jason-harness/0.22.0 reply-cli/0.17.2` instead of `reply-cli/0.17.2`, so calls
made through that program can be told apart from your own. The Jason harness
sets it for each command it runs. The value must be one lower-case name of up to
32 letters, digits or dashes, a `/`, and a version of up to 32 letters, digits,
dots, `+` or `-`; anything else is left out and the User-Agent stays as it is.
It is a label, not an input: it never refuses a command and never prints
anything, and it is read only from the environment of the process. The token
requests a sign-in and its refreshes make, and the revocation a logout sends,
carry the same User-Agent.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for building from source, running the
tests, credential-store internals, and the release process.
