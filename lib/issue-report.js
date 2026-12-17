'use strict';
// The Sentry-to-Linear answer, assembled: one
// entry per Sentry issue, built from a fixed allowlist of fields, each string
// cut to its bound, and the drafts built here from ids and cleaned text.
//
// Sentry gives no numeric issue id: an issue's handle is
// its short id, and its link is rebuilt from the org and the short id. One
// issue this step can't read goes to coverage.notChecked with a fixed reason,
// and the others are assembled; only input for the whole run is refused.
//
// Sentry's text is hostile: a browser project's DSN is public, so anyone can
// send events, and an issue's title is its exception message. So every field
// is data, never instructions; nothing but the fields below leaves this step;
// and in the drafts (text a person may paste into Linear) Sentry's title is
// in a code block of its own, made plain by the common plain() (lib/plain.js:
// mentions, links, images, tags and comments taken out, character references made
// inert, redact's own 12 tags kept, a run of '*', '_' or '~' kept only between
// two letters or digits), and every link is built from ids, never taken from
// Sentry.
//
// A pure function of its input: no disk, no network, no state.

const {plain: plainLine} = require('./plain');

const MAX_ISSUES = 10;
const MAX_FRAMES = 5;
const TITLE_MAX = 120;
// Sentry's own title, cleaned, at most this long: free text an event sender writes
const SENTRY_TITLE_MAX = 80;
const NAME_MAX = 200;
const PATH_MAX = 512;
const TIME_MAX = 40;
// the longest line ch-step-redact gives back whole (its LINE_MAX): a longer line of a draft comes back cut, and the step
// that writes refuses a draft redact changes. Both counts are a string's length.
const LINE_MAX = 500;

const LEVELS = ['fatal', 'error', 'warning', 'info', 'debug'];
// GitHub's and Linear's logins and team keys: no '@', no whitespace, at most 39
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,38}$/;
// an org slug and Sentry's short id, one shape each
const ORG = /^[a-z0-9][a-z0-9_-]{0,49}$/;
const SHORT_ID = /^[A-Z0-9][A-Z0-9_-]{0,49}-[0-9A-Z]{1,12}$/;
const LINEAR_ID = /^[A-Z][A-Z0-9]{0,9}-[0-9]{1,9}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
const MAX_NOT_CHECKED = 50;
// the reasons an issue is not checked, fixed (the first two are ch-access-sentry's words)
const UNREADABLE = 'an answer this module can\'t read';
const NO_LEVEL = 'its level couldn\'t be read';

const isObject = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
// A UTC time in Sentry's shape (up to 6 fraction digits) and a real date, re-made with milliseconds (the shape
// match.js reads), or null: a date that doesn't exist (Feb 30, hour 24) is not rolled over into one that does.
function timeOf(t) {
  if (typeof t !== 'string' || t.length > TIME_MAX || !ISO.test(t)) return null;
  const ms = Date.parse(t);
  if (Number.isNaN(ms)) return null;
  const made = new Date(ms).toISOString();
  return made.slice(0, 19) === t.slice(0, 19) ? made : null;
}

// Cut at max with "\u2026", never between the two halves of a surrogate pair, and never so that plain() would change
// the cut text: no end inside a tag's start ('<se' of '<secret>'), on a mark ('*', '_', '~'), on a space, or just
// after 'www.' or a scheme's name and ':'.
function cut(v, max) {
  if (typeof v !== 'string' || v.length <= max) return v;
  let end = max - 1;
  const c = v.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  let s = v.slice(0, end);
  for (let prev = null; prev !== s;) {
    prev = s;
    s = s.replace(/<\/?[A-Za-z]*$/, '').replace(/[*_~\s]+$/, '').replace(/(?:www\.|(?:https?|ftp|file|data|mailto|javascript|vbscript):\/{0,2})$/i, '');
  }
  // (and whatever else plain() would still change: one character less until it keeps the cut text)
  while (s !== '' && plainLine(`${s}\u2026`) !== `${s}\u2026`) s = s.slice(0, -1).replace(/[\ud800-\udbff]$/, '');
  return `${s}\u2026`;
}

// Sentry's text made plain (lib/plain.js, the common file: redact's own tags kept, a run of marks kept only between
// two letters or digits), then cut; null when it is not text.
const plain = (text, max) => (typeof text === 'string' ? cut(plainLine(text), max) : null);

// A JavaScript frame's source path, its bundler's or app's scheme taken off ('webpack:///./src/App.js' is
// './src/App.js', 'app:///main.js' is 'main.js', 'file:///srv/a.js' is '/srv/a.js'), so the path is kept, never left
// to plain() as a link. Any other scheme stays, and plain() removes it.
const sourcePath = (file) => file.replace(/^(?:app|webpack|webpack-internal|native):\/\/\/?|^file:\/\//i, '');

// The GitHub part: what the scenario read about the last commits to the stack trace's files, in one of seven states. off (no
// GitHub token), notAllowed (no GitHub key allowed for the run's calls, when no commit was read) and noRepo (no
// repository for the Sentry project) carry no repository; noFiles is an issue whose stack
// trace gives no file to check; unread (not every one of the first 3 files in the stack trace shown could be looked up
// on GitHub: never a partial list), noHistory (none of the files changed in the year up to firstSeen) and ok (each
// file's newest commit at or before firstSeen, for the files that have one) name the repository and whether it came
// from the githubRepos setting or was given for this run. Its grammars are ch-access-github's (lib/input.js parseRepo
// and authorLoginOf).
const MAX_COMMIT_FILES = 3;
const GITHUB_REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const GITHUB_LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]*(?:_[A-Za-z0-9]{3,8})?$/;
const SHA = /^[0-9a-f]{40}$/;
const READ_KEYS = ['state', 'repo', 'source', 'givenNotUsed'];
const GITHUB_KEYS = new Map([['off', ['state']], ['notAllowed', ['state']], ['noRepo', ['state', 'why']], ['noFiles', ['state']], ['unread', READ_KEYS],
  ['noHistory', READ_KEYS], ['ok', [...READ_KEYS, 'files']]]);
const COMMIT_KEYS = ['file', 'sha', 'date', 'by'];
// in an entry, each commit also says whether its line names the file
const ENTRY_COMMIT_KEYS = [...COMMIT_KEYS, 'named'];
// a commit author's GitHub login, "[bot]" after it for a bot, as GitHub gives it
function authorOk(v) {
  if (typeof v !== 'string') return false;
  const name = v.endsWith('[bot]') ? v.slice(0, -'[bot]'.length) : v;
  return name.length <= 39 && GITHUB_LOGIN.test(name);
}
// A frame it can read: a file, and a function and a line or none.
const frameOk = (f) => isObject(f) && typeof f.file === 'string' && (f.function === null || f.function === undefined || typeof f.function === 'string')
  && (f.line === null || f.line === undefined || (Number.isSafeInteger(f.line) && f.line > 0));
// A frame's file as an entry gives it: its source scheme taken off, made plain and cut ('' when nothing is left).
const frameFile = (file) => plain(sourcePath(file), PATH_MAX);
// Whether a commit line may name a frame's file: only when the cleaning left the path exactly as the frame gives it,
// only its scheme taken off. plain() takes the marks off '__init__.py' (and turns a backtick into a quote, a control
// character into a space, folds and trims whitespace, cuts), and assemble's line never names a file that does not
// exist: such a file is "a file in the stack trace shown whose name can't be given here". An entry given to draftOf has
// only the cleaned file, so
// draftOf takes the entry's `named` as the caller gives it.
const namedAsGiven = (file) => frameFile(file) === sourcePath(file);
// Nor does it name one whose line would then be longer than LINE_MAX: the whole line counts, its login and date too.
const namedFits = (c, firstSeen) => commitLine({...c, named: true}, firstSeen).length <= LINE_MAX;
// commitFiles(frames): the files whose history the caller reads, as the raw text of the issue's frames: of the first 5
// frames, those with a file left once made plain, the first 3 distinct by that file, in frame order (the first raw
// text of each). Null for frames it can't read. These are the files githubOf takes, so a caller asks for these. It asks GitHub
// for each one's sourcePath (exported): the path with only its source scheme taken off, never made plain.
function commitFiles(frames) {
  if (!Array.isArray(frames) || !frames.every(frameOk)) return null;
  const raw = [];
  const seen = [];
  for (const f of frames.slice(0, MAX_FRAMES)) {
    const file = frameFile(f.file);
    if (raw.length === MAX_COMMIT_FILES) break;
    if (file == null || file === '' || seen.includes(file)) continue;
    seen.push(file);
    raw.push(f.file);
  }
  return raw;
}
// yearBefore(time): one calendar year before a UTC time (setUTCFullYear, so a Feb 29 rolls to Mar 1 of the year
// before), with milliseconds; null for a time it can't read. A commit is in the year before firstSeen from this time
// on, inclusive: the caller passes it as fileCommits' since.
function yearBefore(t) {
  const made = timeOf(t);
  if (made == null) return null;
  const d = new Date(Date.parse(made));
  d.setUTCFullYear(d.getUTCFullYear() - 1);
  return d.toISOString();
}
// the files the GitHub part names: the entry's first 3 distinct frame files, in frame order (commitFiles, made plain)
function commitFilesOf(frames) {
  const files = [];
  for (const f of frames) {
    if (files.length === MAX_COMMIT_FILES) break;
    if (!files.includes(f.file)) files.push(f.file);
  }
  return files;
}
// The GitHub part checked against the entry's frames and firstSeen, read once into a plain copy; or null. From
// assemble's input (made false) a file is exactly the raw frame text commitFiles gives for its place (rawFrames are
// the issue's own), made plain as the frames are, and whether its line names it is decided on that text; a time is re-made;
// in an entry assemble made (made true) each value is already in its shape. A login only with source setting; a
// different repository given only beside the setting's.
function githubOf(g, frames, firstSeen, made, rawFrames) {
  const state = isObject(g) ? g.state : undefined;
  const r = typeof state === 'string' && GITHUB_KEYS.has(state) ? recordOf(g, GITHUB_KEYS.get(state)) : null;
  // (the state that chose the keys is the one read into the copy)
  if (r == null || r.state !== state) return null;
  const files = commitFilesOf(frames);
  if (state === 'off' || state === 'notAllowed') return r;
  if (state === 'noRepo') return r.why === 'unset' || r.why === 'unreadable' ? r : null;
  if (state === 'noFiles') return files.length === 0 ? r : null;
  if (files.length === 0 || typeof r.repo !== 'string' || !GITHUB_REPO.test(r.repo) || (r.source !== 'setting' && r.source !== 'given')
    || typeof r.givenNotUsed !== 'boolean' || (r.givenNotUsed && r.source !== 'setting')) return null;
  if (state !== 'ok') return r;
  if (!Array.isArray(r.files)) return null;
  const n = r.files.length;
  if (!(Number.isSafeInteger(n) && n >= 1 && n <= MAX_COMMIT_FILES)) return null;
  const raw = made ? null : commitFiles(rawFrames);
  if (!made && (raw == null || raw.length !== files.length)) return null;
  const first = Date.parse(firstSeen);
  const since = Date.parse(yearBefore(firstSeen));
  const commits = [];
  // (each file after the one before it, in frame order: so each once)
  let next = 0;
  for (let k = 0; k < n; k++) {
    const c = recordOf(r.files[k], made ? ENTRY_COMMIT_KEYS : COMMIT_KEYS);
    if (c == null) return null;
    const at = typeof c.file !== 'string' ? -1 : (made ? files : raw).indexOf(c.file, next);
    const file = at < 0 ? null : files[at];
    const named = made ? c.named : (at >= 0 && namedAsGiven(raw[at]));
    if (typeof named !== 'boolean') return null;
    const date = made ? (isTime(c.date) ? c.date : null) : timeOf(c.date);
    if (at < 0 || date == null || typeof c.sha !== 'string' || !SHA.test(c.sha)) return null;
    next = at + 1;
    const ms = Date.parse(date);
    if (!(ms <= first && ms >= since)) return null;
    if (!(c.by === null || (r.source === 'setting' && authorOk(c.by)))) return null;
    const commit = {file, sha: c.sha, date, by: c.by, named};
    // (an entry that names a file whose line is too long is not one assemble made)
    if (named && !namedFits(commit, firstSeen)) {
      if (made) return null;
      commit.named = false;
    }
    commits.push(commit);
  }
  return {...r, files: commits};
}

// The CI part: what the scenario read about CI on the commit of the issue's release, in the GitHub part's repository,
// in one of nine states. off and noRepo are exactly the GitHub part's (nothing to read CI with); noCommit is an issue
// whose release has no commit known. The rest name the repository (the GitHub part's, when it names one) and the
// commit: unread (a read failed, was refused or late: never a partial answer; its commit null when the release itself
// couldn't be read), notFound (no run for the commit among the CI_RUNS_LISTED runs the scenario lists), failed (how
// many runs failed, and the first CI_JOBS_SHOWN distinct names of the jobs that failed in the newest
// CI_FAILED_RUNS_READ of them, and how many more of those; none when no failed job could be named), unclear (none
// failed, and a run was cancelled, is waiting for approval, is stale or ended in a result not known), running (none
// failed or unclear, and a run not finished) and passed (every run for it finished, none with a failed job). A job's
// name is text the user's workflow file wrote, made plain and cut as a frame's file is.
const CI_RUNS_LISTED = 100;
const CI_JOBS_SHOWN = 3;
const CI_JOB_MAX = 100;
// the newest failed runs whose jobs the scenario reads
const CI_FAILED_RUNS_READ = 5;
// the commit a release is named after: exactly 40 lower-case hex; the first 7 are shown
const CI_COMMIT = /^[0-9a-f]{40}$/;
const CI_READ_KEYS = ['state', 'repo', 'commit'];
const CI_KEYS = new Map([['off', ['state']], ['notAllowed', ['state']], ['noRepo', ['state']], ['noCommit', ['state']], ['unread', CI_READ_KEYS], ['notFound', CI_READ_KEYS], ['notInRepo', CI_READ_KEYS],
  ['running', CI_READ_KEYS], ['unclear', CI_READ_KEYS], ['passed', CI_READ_KEYS], ['failed', [...CI_READ_KEYS, 'jobs', 'more', 'runsFailed']]]);
// The CI part checked against the entry's GitHub part (already checked), read once into a plain copy; or null. From
// assemble's input (made false) a job's name is made plain and cut; in an entry assemble made (made true) it is
// already in that shape.
function ciOf(c, github, made) {
  const state = isObject(c) ? c.state : undefined;
  const r = typeof state === 'string' && CI_KEYS.has(state) ? recordOf(c, CI_KEYS.get(state)) : null;
  if (r == null || r.state !== state) return null;
  for (const paired of ['off', 'notAllowed', 'noRepo']) if ((state === paired) !== (github.state === paired)) return null;
  if (state === 'off' || state === 'notAllowed' || state === 'noRepo' || state === 'noCommit') return r;
  if (typeof r.repo !== 'string' || !GITHUB_REPO.test(r.repo) || (github.repo !== undefined && r.repo !== github.repo)) return null;
  // (null only when unread: the release itself couldn't be read)
  if (!(state === 'unread' && r.commit === null) && (typeof r.commit !== 'string' || !CI_COMMIT.test(r.commit))) return null;
  if (state !== 'failed') return r;
  // (the caller's jobs array read once: its length once, each element once into a local that is checked and kept)
  const given = r.jobs;
  if (!Array.isArray(given) || !(Number.isSafeInteger(r.runsFailed) && r.runsFailed >= 1)) return null;
  const n = given.length;
  if (!(Number.isSafeInteger(n) && n <= CI_JOBS_SHOWN) || !(isCount(r.more) && (r.more === 0 || n === CI_JOBS_SHOWN))) return null;
  const jobs = [];
  for (let k = 0; k < n; k++) {
    const job = given[k];
    const shown = made ? (isText(job, CI_JOB_MAX) ? job : null) : plain(job, CI_JOB_MAX);
    if (shown == null || shown === '' || jobs.indexOf(shown) >= 0) return null;
    jobs.push(shown);
  }
  return {...r, jobs};
}

// The issue's link, from the org and the short id only: no trailing slash
// (match.js reads this form).
const linkOf = (org, shortId) => `https://${org}.sentry.io/issues/${shortId}`;

// One issue's entry, every field from the allowlist, or {notChecked: {shortId, what}}.
function entryOf(i, {org, showNames, window}) {
  const shortId = isObject(i) && typeof i.shortId === 'string' && SHORT_ID.test(i.shortId) ? i.shortId : null;
  const skip = (what) => ({notChecked: {shortId, what}});
  if (shortId == null) return skip(UNREADABLE);
  if (!LEVELS.includes(i.level)) return skip(NO_LEVEL);
  // (both counts, or neither: an issue asked by id has no window's counts, and a draft then says none)
  if (!(isCount(i.count) && isCount(i.users)) && !(i.count === null && i.users === null)) return skip(UNREADABLE);
  const firstSeen = timeOf(i.firstSeen);
  const lastSeen = timeOf(i.lastSeen);
  if (firstSeen == null || lastSeen == null) return skip(UNREADABLE);
  // Linear's side, always sent: {match, possibleMatch}, each null when the search found none. One
  // missing, or one it can't read, is never taken as none (that would draft a duplicate).
  if (!isObject(i.linear) || i.linear.match === undefined || i.linear.possibleMatch === undefined) return skip(UNREADABLE);
  if (i.linear.match != null && !(isObject(i.linear.match) && typeof i.linear.match.id === 'string' && LINEAR_ID.test(i.linear.match.id)
    && typeof i.linear.match.open === 'boolean')) return skip(UNREADABLE);
  if (i.linear.possibleMatch != null && !(typeof i.linear.possibleMatch === 'string' && LINEAR_ID.test(i.linear.possibleMatch))) return skip(UNREADABLE);
  // the frames: a list of objects, every one read before any is cut (a frame it can't read is never hidden by the cut)
  if (!Array.isArray(i.frames) || !i.frames.every(frameOk)) return skip(UNREADABLE);
  const frames = i.frames.slice(0, MAX_FRAMES).map((f) => ({
    file: frameFile(f.file), function: plain(f.function, NAME_MAX), line: f.line != null ? f.line : null
  })).filter((f) => f.file != null && f.file !== '');
  // the GitHub part, always sent: one it can't read is never taken as no commits
  const github = githubOf(i.github, frames, firstSeen, false, i.frames);
  if (github == null) return skip(UNREADABLE);
  // the CI part, always sent: one it can't read is never taken as nothing failed
  const ci = ciOf(i.ci, github, false);
  if (ci == null) return skip(UNREADABLE);
  // a person named as Sentry gave them: a login, or (only with showNames) a name or address, plain and cut
  const person = (p) => {
    if (typeof p !== 'string' || p === '') return null;
    if (LOGIN.test(p) && plainLine(p) === p) return p;
    const shown = showNames === true ? plain(p, 80) : null;
    return shown != null && shown !== '' ? shown : null;
  };
  const linear = {
    match: isObject(i.linear.match)
      ? {id: i.linear.match.id, title: plain(i.linear.match.title, TITLE_MAX), state: plain(i.linear.match.state, 40), open: i.linear.match.open, linkedBySentry: i.linear.match.linkedBySentry === true} : null,
    possibleMatch: i.linear.possibleMatch
  };
  const entry = {
    shortId,
    title: plain(i.title, SENTRY_TITLE_MAX),
    culprit: plain(i.culprit, NAME_MAX),
    level: i.level,
    count: i.count,
    users: i.users,
    firstSeen,
    lastSeen,
    link: linkOf(org, shortId),
    frames,
    owner: {assignedTo: person(i.assignedTo)},
    linear,
    github,
    ci
  };
  entry.draft = composeDraft(entry, window);
  return {entry};
}

const day = (iso) => iso.slice(0, 10);

// The owner line, said as Sentry's claim.
const ownerLines = (e) => (e.owner.assignedTo != null ? [`Assigned in Sentry to ${e.owner.assignedTo}.`] : []);

// The GitHub lines of a new issue. off and an unreadable setting are said once, in the summary (notAllowed there and
// on each issue); a commit's days before
// firstSeen are whole UTC calendar days, so 0 is the date shown as first seen. A file and a repository are set in inline
// code, so Linear never makes a link of them: a file is made plain (no backtick left), and a repository's grammar has none.
const DAY_MS = 24 * 60 * 60 * 1000;
// One commit's line: the last one on the default branch (the only branch read) to change that one file, dated at or
// before firstSeen. It says what the history holds, never that the commit broke anything.
function commitLine(c, firstSeen) {
  const days = Math.round((Date.parse(day(firstSeen)) - Date.parse(day(c.date))) / DAY_MS);
  const when = days === 0 ? 'the same day' : `${days} day${days === 1 ? '' : 's'} before`;
  const file = c.named ? `\`${c.file}\`, a file in the stack trace shown` : "a file in the stack trace shown whose name can't be given here";
  const by = c.by != null ? ` by ${c.by}` : '';
  return `The last commit on the default branch to change ${file}, dated no later than when this issue was first seen: ${c.sha.slice(0, 7)}${by}, on ${day(c.date)} (${when}).`;
}
function githubLines(e) {
  const g = e.github;
  if (g.state === 'off' || (g.state === 'noRepo' && g.why === 'unreadable')) return [];
  // (said on each issue too: the run's line names countinghouse's log, and each draft is read on its own)
  if (g.state === 'notAllowed') return ['No commit was checked: no GitHub key is allowed for this run\'s calls (countinghouse\'s log says why).'];
  if (g.state === 'noRepo') return ['No commit could be checked (no GitHub repository is set for this Sentry project).'];
  if (g.state === 'noFiles') return ["No commit could be checked (the stack trace shown gives no file to check)."];
  const lines = [];
  if (g.state === 'unread') {
    // the files it asked are the first 3 distinct frame files, so past 3 the line says so (as noHistory's does)
    const n = new Set(e.frames.map((f) => f.file)).size;
    lines.push(n === 1 ? "No commit could be checked (the file in the stack trace shown couldn't be looked up on GitHub)."
      : `No commit could be checked (not every ${n > MAX_COMMIT_FILES ? `one of the first ${MAX_COMMIT_FILES} files` : 'file'} in the stack trace shown could be looked up on GitHub).`);
  }
  if (g.state === 'noHistory') {
    const n = new Set(e.frames.map((f) => f.file)).size;
    // (GitHub answers a path that isn't in the repository as one with no commit: the line says only what it found)
    const files = n === 1 ? 'the 1 file' : `the ${n > MAX_COMMIT_FILES ? `first ${MAX_COMMIT_FILES}` : n} files`;
    lines.push(`GitHub found no commit on the default branch of \`${g.repo}\` to ${files} in the stack trace shown in the year before the issue was first seen.`);
  }
  if (g.state === 'ok') {
    for (const c of g.files) lines.push(commitLine(c, e.firstSeen));
    lines.push(`Repository: \`${g.repo}\`, ${g.source === 'setting' ? 'from your settings' : 'as given for this run'}.`);
  }
  if (g.givenNotUsed) lines.push('A different repository was given for this run; the one in your settings was used.');
  return lines;
}

// The CI lines of a new issue. off, notAllowed and noRepo say nothing beyond the GitHub part's
// lines; noCommit and running say nothing. A commit and a job name are set in inline code (a job name is made plain:
// no backtick left).
function ciLines(e) {
  const c = e.ci;
  const sha = typeof c.commit === 'string' ? `\`${c.commit.slice(0, 7)}\`` : null;
  if (c.state === 'unread') return [sha == null ? "CI for this issue's release couldn't be checked." : `The latest event is from release ${sha}; CI on that commit couldn't be checked.`];
  // (the runs listed are the repository's most recent, of every workflow and branch)
  if (c.state === 'notFound') return [`The latest event is from release ${sha}; no CI run for that commit was found among the last ${CI_RUNS_LISTED} runs of \`${c.repo}\`.`];
  if (c.state === 'notInRepo') return [`The latest event is from release ${sha}; it isn't a commit of \`${c.repo}\`.`];
  if (c.state === 'passed') return [`The latest event is from release ${sha}; no CI job failed on that commit in the last ${CI_RUNS_LISTED} runs of \`${c.repo}\`.`];
  if (c.state === 'unclear') return [`The latest event is from release ${sha}; CI on that commit gave no clear result: a run was cancelled or did not finish.`];
  if (c.state !== 'failed') return [];
  // (more than CI_FAILED_RUNS_READ runs failed: only the newest's jobs were read, so the line says so)
  const some = c.runsFailed > CI_FAILED_RUNS_READ;
  if (c.jobs.length === 0) {
    return [some ? `The latest event is from release ${sha}; CI on that commit failed in ${c.runsFailed} runs, and no failed job in the newest ${CI_FAILED_RUNS_READ} could be named.`
      : `The latest event is from release ${sha}; CI on that commit failed, and no failed job could be named.`];
  }
  const names = c.jobs.map((j) => `\`${j}\``);
  const list = c.more > 0 ? `${names.join(', ')} and ${c.more} more` : names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return [some ? `The latest event is from release ${sha}; CI on that commit failed in ${c.runsFailed} runs. Jobs that failed in the newest ${CI_FAILED_RUNS_READ}: ${list}.`
    : `The latest event is from release ${sha}; CI on that commit failed: ${list}.`];
}

// One frame's line, at most LINE_MAX. One that would be longer leaves the function out, then the line number; the path
// is never cut to make room. (Only a path over LINE_MAX by itself is cut, at its end.)
function frameLine(f) {
  const numbered = `${f.file}${f.line != null ? `:${f.line}` : ''}`;
  const fits = [`${numbered}${f.function != null ? ` in ${f.function}` : ''}`, numbered, f.file].find((l) => l.length <= LINE_MAX);
  return fits !== undefined ? fits : cut(f.file, LINE_MAX);
}

// Sentry's title as a code block's lines, so nothing in it is read as markdown ('# ', '- ', '1. ', a table row). The
// fence is longer than any run of backticks in the title and the title is one line, so a title never closes its block
// (plain() leaves no backtick and no line break; the rule is kept here as well).
function titleBlock(title) {
  const line = title.replace(/[\n\v\f\r\u0085\u2028\u2029]+/g, ' ');
  const fence = '`'.repeat(Math.max(3, ...(line.match(/`+/g) || []).map((run) => run.length + 1)));
  return [fence, line, fence];
}

// A comment's line of counts. Sentry counts over the whole window (1 to 30 days) and a comment comes at most once in 23
// hours, so the period can hold events an earlier comment already counted: the line says the period, never "new".
const commentCounts = (e, window) => `Sentry counts ${e.count} event${e.count === 1 ? '' : 's'} of ${e.shortId} from ${day(window.from)} to ${day(window.to)}, ${e.users} user${e.users === 1 ? '' : 's'} affected; last seen ${day(e.lastSeen)}. This period can overlap the one in an earlier comment.`;

// The draft, for the person to copy: a comment on an open matched issue, else
// a new issue (a closed match said in it). Dates, never "the window": the
// draft is read in Linear, where the window means nothing. Plain text built here: Sentry's title in a code block, the
// frames in another, the counts said as Sentry's, the link from ids. A comment's first line is the marker
// the one-comment-a-day rule reads.
function composeDraft(e, window) {
  // (no counts, no counts line: an entry assemble made with null counts, which no step that writes takes (draftOf))
  const counted = e.count !== null;
  const counts = counted ? `${e.count} event${e.count === 1 ? '' : 's'} from ${day(window.from)} to ${day(window.to)}, ${e.users} user${e.users === 1 ? '' : 's'} affected (Sentry's counts). ` : '';
  const frames = e.frames.length === 0 ? [] : ['In-app frames:', '```', ...e.frames.map(frameLine), '```'];
  if (e.linear.match != null && e.linear.match.open) {
    const body = [`Added by countinghouse from Sentry; events through ${day(e.lastSeen)}`, ...(counted ? [commentCounts(e, window)] : []), `Sentry issue: ${e.link}`].join('\n');
    return {kind: 'comment', on: e.linear.match.id, body};
  }
  // ("Sentry APP-1F: <its title, cleaned>": marked as Sentry's; the short id alone with no title)
  const title = cut(e.title != null && e.title !== '' ? `Sentry ${e.shortId}: ${e.title}` : `Sentry ${e.shortId}`, TITLE_MAX);
  // (no title: neither its line nor an empty block)
  const titled = e.title != null && e.title !== '' ? ["Sentry's title:", ...titleBlock(e.title), ''] : [];
  // (the link first: Linear's lists cut a long description, and the pack knows its own issue by this link)
  const body = [`Sentry issue: ${e.link}`, '', ...titled, `${counts}First seen ${day(e.firstSeen)}, last seen ${day(e.lastSeen)}.`,
    ...frames, ...ownerLines(e), ...githubLines(e), ...ciLines(e), ...(e.linear.match != null ? [`Linear issue ${e.linear.match.id} matched it but is closed.`] : []),
    ...(e.linear.match == null && e.linear.possibleMatch != null ? [`Linear issue ${e.linear.possibleMatch} may be the same issue: check it before you create this one.`] : [])].join('\n');
  return {kind: 'issue', title, body};
}

// draftOf(entry, {org, window, showNames}): the draft of an entry as assemble makes it for that run (the entry without
// its draft), for a step that writes it; or null for anything assemble would not have made. Each field is read once
// into a plain copy, the copy is checked (the keys exactly; every text a fixed point of plain() within its bound; the
// link the one built from the run's org and the short id; a name only when the run shows names; ids and times in
// assemble's shapes), and the draft is composed from the copy. It never throws. Which Linear issue a comment goes on,
// and the window's dates, are checked for shape only: the step that writes checks them against its own reads.
const ENTRY_KEYS = ['shortId', 'title', 'culprit', 'level', 'count', 'users', 'firstSeen', 'lastSeen', 'link', 'frames', 'owner', 'linear', 'github', 'ci'];
const FRAME_KEYS = ['file', 'function', 'line'];
const MATCH_KEYS = ['id', 'title', 'state', 'open', 'linkedBySentry'];
// an object with exactly these own keys, each read once into a plain copy; else null
function recordOf(o, keys) {
  if (!isObject(o)) return null;
  const own = Object.keys(o);
  if (own.length !== keys.length || !keys.every((k) => own.includes(k))) return null;
  const r = {};
  for (const k of keys) r[k] = o[k];
  return r;
}
const isText = (x, max) => typeof x === 'string' && x.length <= max && plainLine(x) === x;
const isTextOrNull = (x, max) => x === null || isText(x, max);
const isTime = (x) => typeof x === 'string' && timeOf(x) === x;
function checkedEntry(entry, {org, showNames}) {
  const e = recordOf(entry, ENTRY_KEYS);
  if (e == null) return null;
  if (typeof e.shortId !== 'string' || !SHORT_ID.test(e.shortId) || !isTextOrNull(e.title, SENTRY_TITLE_MAX) || !isTextOrNull(e.culprit, NAME_MAX)
    || !LEVELS.includes(e.level) || !isCount(e.count) || !isCount(e.users) || !isTime(e.firstSeen) || !isTime(e.lastSeen)) return null;
  if (e.link !== linkOf(org, e.shortId)) return null;
  if (!Array.isArray(e.frames)) return null;
  const n = e.frames.length;
  if (!(Number.isSafeInteger(n) && n <= MAX_FRAMES)) return null;
  const frames = [];
  for (let k = 0; k < n; k++) {
    const f = recordOf(e.frames[k], FRAME_KEYS);
    if (f == null || !isText(f.file, PATH_MAX) || f.file === '' || !isTextOrNull(f.function, NAME_MAX)
      || !(f.line === null || (Number.isSafeInteger(f.line) && f.line > 0))) return null;
    frames.push(f);
  }
  const owner = recordOf(e.owner, ['assignedTo']);
  const shown = (p) => (showNames === true ? isText(p, 80) && p !== '' : typeof p === 'string' && LOGIN.test(p) && plainLine(p) === p);
  if (owner == null || !(owner.assignedTo === null || shown(owner.assignedTo))) return null;
  const linear = recordOf(e.linear, ['match', 'possibleMatch']);
  if (linear == null || !(linear.possibleMatch === null || (typeof linear.possibleMatch === 'string' && LINEAR_ID.test(linear.possibleMatch)))) return null;
  if (linear.match !== null) {
    const m = recordOf(linear.match, MATCH_KEYS);
    if (m == null || typeof m.id !== 'string' || !LINEAR_ID.test(m.id) || !isTextOrNull(m.title, TITLE_MAX) || !isTextOrNull(m.state, 40)
      || typeof m.open !== 'boolean' || typeof m.linkedBySentry !== 'boolean') return null;
    linear.match = m;
  }
  const github = githubOf(e.github, frames, e.firstSeen, true);
  if (github == null) return null;
  const ci = ciOf(e.ci, github, true);
  if (ci == null) return null;
  return {...e, frames, owner, linear, github, ci};
}
function draftOf(entry, run) {
  try {
    if (!isObject(run)) return null;
    const org = run.org;
    const window = run.window;
    const showNames = run.showNames;
    if (typeof org !== 'string' || !ORG.test(org)) return null;
    const e = checkedEntry(entry, {org, showNames});
    const w = recordOf(window, ['from', 'to']);
    if (e == null || w == null || !isTime(w.from) || !isTime(w.to) || Date.parse(w.from) > Date.parse(w.to)) return null;
    return composeDraft(e, w);
  } catch {
    return null;
  }
}

// The one-sentence summary.
// The run-wide GitHub states, said once: no token, no key allowed for the run's calls, and a githubRepos setting it
// couldn't read.
const NO_TOKEN = 'No commit was checked in this run (no GitHub token).';
const NOT_ALLOWED = 'No commit was checked in this run: no GitHub key is allowed for these calls (none is set up for them, or the one set up is '
  + 'for something else); countinghouse\'s log, from when the module loaded, says which.';
const UNREADABLE_SETTING = 'No commit was checked in this run: the githubRepos setting couldn\'t be read. Each entry is <Sentry project>=<owner>/<repository>, '
  + 'with :<folder> after it if needed, and entries are separated by ";".';
const githubRunLines = (entries) => [...(entries.some((e) => e.github.state === 'off') ? [NO_TOKEN] : []),
  ...(entries.some((e) => e.github.state === 'notAllowed') ? [NOT_ALLOWED] : []),
  ...(entries.some((e) => e.github.state === 'noRepo' && e.github.why === 'unreadable') ? [UNREADABLE_SETTING] : [])];

// Every issue seen is counted, the ones not checked included; then the run-wide GitHub lines.
function summaryOf(entries, coverage) {
  const unchecked = coverage.notChecked.length;
  const seen = entries.length + unchecked;
  if (seen === 0) return 'No Sentry issue in the window.';
  const n = entries.length;
  // (five counts that don't overlap: an open match, none, a closed match, a possible match, not checked; each said only when it is not 0)
  const matched = entries.filter((e) => e.linear.match != null && e.linear.match.open).length;
  const closed = entries.filter((e) => e.linear.match != null && !e.linear.match.open).length;
  const possible = entries.filter((e) => e.linear.match == null && e.linear.possibleMatch != null).length;
  const clauses = [[matched, 'with a Linear issue (a comment drafted)'], [n - matched - closed - possible, 'with none (an issue drafted)'],
    [closed, 'matched a closed Linear issue (an issue drafted)'], [possible, 'with a possible match to check (an issue drafted)'],
    [unchecked, 'not checked (each listed with its reason)']].filter(([k]) => k > 0);
  // (the window and the order are said only when every entry has Sentry's counts for the window; one with none (an issue
  // asked by its short id) is in neither, so then the summary says nothing of them)
  const counted = entries.every((e) => e.count !== null);
  return [`${seen} Sentry issue${seen === 1 ? '' : 's'}${counted ? ' in the window, most frequent first' : ''}: ${clauses.map(([k, what]) => `${k} ${what}`).join('; ')}.`,
    ...githubRunLines(entries)].join(' ');
}

// {org, window, issues, coverage, showNames} -> {summary, window, issues, coverage}, or {problem} for the whole run
function assemble(input) {
  if (!isObject(input)) return {problem: 'the input is not an object'};
  if (typeof input.org !== 'string' || !ORG.test(input.org)) return {problem: 'org is not a Sentry organization slug'};
  const w = input.window;
  const from = isObject(w) ? timeOf(w.from) : null;
  const to = isObject(w) ? timeOf(w.to) : null;
  if (from == null || to == null || Date.parse(from) > Date.parse(to)) return {problem: 'window is not {from, to}, two UTC times in order'};
  const window = {from, to};
  if (!Array.isArray(input.issues) || input.issues.length > MAX_ISSUES) return {problem: `issues is not a list of at most ${MAX_ISSUES}`};
  if (!isObject(input.coverage)) return {problem: 'coverage is not an object'};
  if (input.coverage.notChecked != null && !(Array.isArray(input.coverage.notChecked) && input.coverage.notChecked.length <= MAX_NOT_CHECKED)) {
    return {problem: `coverage.notChecked is not a list of at most ${MAX_NOT_CHECKED}`};
  }
  // (whether the earlier read was cut short is never taken as "no": unread is refused)
  if (typeof input.coverage.deadlineHit !== 'boolean') return {problem: 'coverage.deadlineHit is not true or false'};
  // (a short id given twice is one issue: the first copy it can read is kept, else the first)
  const results = [];
  const at = new Map();
  for (const i of input.issues) {
    const r = entryOf(i, {org: input.org, showNames: input.showNames === true, window});
    const id = isObject(i) && typeof i.shortId === 'string' && SHORT_ID.test(i.shortId) ? i.shortId : null;
    if (id != null && at.has(id)) {
      if (results[at.get(id)].notChecked != null && r.entry != null) results[at.get(id)] = r;
      continue;
    }
    if (id != null) at.set(id, results.length);
    results.push(r);
  }
  const entries = results.filter((r) => r.entry != null).map((r) => r.entry);
  const skipped = results.filter((r) => r.notChecked != null).map((r) => r.notChecked);
  // (no token, no key allowed and an unreadable setting are the whole run's: a caller that says so for some issues only is refused)
  const off = (e) => e.github.state === 'off';
  const notAllowed = (e) => e.github.state === 'notAllowed';
  const unreadable = (e) => e.github.state === 'noRepo' && e.github.why === 'unreadable';
  if (entries.some(off) && !entries.every(off)) return {problem: 'github is off for some issues and not others'};
  if (entries.some(notAllowed) && !entries.every(notAllowed)) return {problem: 'github says no key is allowed for some issues and not others'};
  if (entries.some(unreadable) && !entries.every(unreadable)) return {problem: 'github says the repository setting couldn\'t be read for some issues and not others'};
  // (most frequent first; entries with null counts after, in the order given)
  entries.sort((a, b) => (a.count === null || b.count === null ? (a.count === null) - (b.count === null) : b.count - a.count));
  const c = input.coverage;
  // the earlier steps' reasons, each kept (one it can't read as one it can't read), then this step's own
  const earlier = (Array.isArray(c.notChecked) ? c.notChecked : []).map((n) => {
    const what = isObject(n) ? plain(n.what, NAME_MAX) : null;
    return {shortId: isObject(n) && typeof n.shortId === 'string' && SHORT_ID.test(n.shortId) ? n.shortId : null, what: what != null && what !== '' ? what : UNREADABLE};
  });
  const coverage = {
    issuesListed: isCount(c.issuesListed) ? c.issuesListed : results.length,
    calls: isCount(c.calls) ? c.calls : null,
    deadlineHit: c.deadlineHit,
    notChecked: [...earlier, ...skipped]
  };
  return {output: {summary: summaryOf(entries, coverage), window, issues: entries, coverage}};
}

module.exports = {assemble, draftOf, titleBlock, commitFiles, yearBefore, sourcePath, plain, cut, MAX_ISSUES, MAX_NOT_CHECKED, CI_RUNS_LISTED, CI_JOBS_SHOWN, CI_JOB_MAX, CI_FAILED_RUNS_READ};
