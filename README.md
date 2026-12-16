# @countinghouse/ch-access-linear

A countinghouse access module for Linear. It reads Linear issues and comments the key can see, and creates issues and
adds comments only in the team the linearTeam setting names, through Linear's MCP server. It never updates or closes an
issue. The runtime sends the key to Linear. In a worker, which is how ch-local always runs modules, this module's code
is not given it.

It is the Linear side of the sentry-to-linear pack, which files Sentry issues into Linear.

Needs countinghouse 9.0.0 or later. An earlier countinghouse refuses to load this module: it doesn't know the list of
the remote server's tools the module declares.

## The actions

Each action is `linearService.<name>`:

- `team`: The Linear team named by the linearTeam setting, looked up by its key: its id, or why it couldn't be looked
  up.
- `search`: The Linear issues of a team that a search finds, read to the end (at most 1,000): by a Sentry issue's link,
  or by its short id, one word of its title, or both.
- `readBack`: The Linear issues of a team created since a time, archived ones included, read to the end (at most 1,000).
- `getIssue`: One Linear issue, by its id.
- `comments`: A Linear issue's comments, read to the end (at most 1,000).
- `pending`: The writes earlier calls started or made for one Sentry organization and one Linear team, from this
  machine's records: those not known to be finished, and those made in the last 24 hours and 10 minutes. It writes
  nothing to Linear and changes none of its records.
- `createIssue`: Creates one Linear issue in the team for one Sentry issue, with a text it builds from that issue's
  details, or says why not. It checks the text first, searches Linear for an issue that already links to it, and
  creates at most 20 issues a team for each Sentry organization, and at most 60 a team from each machine, in any 24
  hours.
- `addComment`: Adds one comment to the open Linear issue that links to a Sentry issue, or says why not. It finds that
  issue itself, and adds at most one comment an issue in any 23 hours, none from the machine that created the issue in
  the issue's first 23 hours, and, from each machine, 50 a team in any 24 hours.

## Settings and key

- `linearTeam` (required): your Linear team's key, the letters before its issue numbers (ENG for ENG-123), not the
  team's name. This module writes issues and comments in this team only. Until it is set, no Linear tool is called: the
  runtime refuses the call, or the module's load. Removing it stops new calls; a call already under way, or a task for
  up to 24 hours, finishes with the team it started with.
- The key is a Linear API key, given to the runtime as the credential `LINEAR_TOKEN`; the runtime sends it to Linear.
  When you make the Linear key, choose 'Only select permissions…' and tick Read, 'Create and update issues' and 'Create
  comments'; under Team access, choose 'Select teams' and select only the team the sentry-to-linear pack should file
  into. The narrowest Linear key the pack can use can also update issues; the pack itself only creates issues and adds
  comments.
- Adding a Linear key that can write to ch-access-linear turns writes on: the sentry-to-linear pack then creates issues
  and adds comments in your team by itself (at most 20 new issues a team for each Sentry organization in any 24 hours,
  one comment an issue every 23 hours). With a read-only key, the pack gives drafts.

## Limits on writes

The sentry-to-linear pack creates at most 20 new issues a team for each Sentry organization, and at most 60 a team from
each machine, in any 24 hours, and adds at most one comment an issue every 23 hours (so a daily run comments once a
day), none from the machine that created the issue in the issue's first 23 hours, and, from each machine, at most 50
comments a team in any 24 hours. For its first 24 hours of keeping records on a machine, such as a fresh CI runner, it
drafts comments instead of adding them; new issues are still created.

Here a machine is one ch-access-linear data folder, where these records are kept: two countinghouse homes on one
computer each have their own and count apart.

These checks look at Linear just before each write. When two machines run the sentry-to-linear pack for the same team
and their runs overlap, both can pass them: an issue or a comment can then be written twice, and the limit of 20 new
issues can be passed by a few. Run it from one machine, or set the runs several minutes apart.

The records it keeps on this machine, of writes under way and writes made, are in the module's data folder. No read
uses a record older than 48 hours, and the next write removes it.

## What it calls

Six of Linear's MCP tools: `get_team`, `list_issues`, `get_issue`, `list_comments`, `save_issue` and `save_comment`. Any
other Linear tool is refused before a call is made. On every write it also calls two other modules, to check the text
before it is sent: ch-step-log-clean and ch-step-redact.

## Publishing

Releases are published by `.github/workflows/publish.yml` under npm
trusted publishing: a `v<version>` tag on a `main` commit whose
package.json carries that version. No npm token exists anywhere and no 2FA
code is typed for a release. One-time setup on npmjs.com, by the
maintainer: the package is first published by hand, as a placeholder: in an empty
directory, a package.json holding only name, version "0.0.1-placeholder.0"
and description "Placeholder for the first release; not for use. Install a
released version.", then `npm publish --access public --tag placeholder`
(2FA). The one-time placeholder publish uses a throwaway pre-release
version (e.g. 0.0.1-placeholder.0) under a dist-tag other than latest
(e.g. `--tag placeholder`), never the release's version; deprecate it once
the real version is out. Then check `npm dist-tag ls <package>`: if
`latest` names the placeholder, `npm install <package>` installs it until
the real version is published (publishing the real version without
`--tag` moves `latest` to it), so publish the real version before the
package's name is given to anyone. Then **Settings → Trusted publishing → GitHub
Actions** with owner `mchen6`, repository `ch-access-linear`, workflow
`publish.yml`, environment `npm-release`, allowing `npm publish` as well as
`npm stage publish`;
then **Settings → Publishing access → Require two-factor authentication
and disallow tokens**. A new trusted-publisher configuration must publish
once within two days or it expires. The publish job runs in the
repository's `npm-release` environment and waits there for the
maintainer's approval before it publishes.

## License

Apache-2.0
