'use strict';
// The setting is a team key of ASCII letters and digits; the module compares get_team's
// returned key itself, folding ASCII case only; the id must be a uuid; save_issue's teamId must be that uuid, and an
// answer without one is a mismatch.
const test = require('node:test');
const assert = require('node:assert');
const {makeStandIn} = require('../testing/stand-in');
const {resolveTeam, settingTeam, madeInTeam} = require('../lib/team');

const TEAM = 'a1b2c3d4-0000-4000-8000-0123456789ab';
const ok = (body) => ({content: [{type: 'text', text: JSON.stringify(body)}]});
const team = (over = {}) => ({id: TEAM, key: 'ENG', name: 'Eng Team', ...over});
const run = async (setting, answer) => {
  const s = makeStandIn({linear: () => (answer instanceof Error || (answer && answer.isError) ? answer : ok(answer)), sentry: () => ok({}), clock: () => 0});
  const r = await resolveTeam(s.ctx, setting);
  return {r, calls: s.calls.length, s};
};

test('the exact key and an ASCII case change resolve to the uuid', async () => {
  assert.deepStrictEqual((await run('ENG', team())).r, {ok: true, team: TEAM});
  assert.deepStrictEqual((await run('eng', team())).r, {ok: true, team: TEAM});
  assert.deepStrictEqual((await run('ENG', team({key: 'eng'}))).r, {ok: true, team: TEAM});
});

test('Linear\'s uuid in any letter case resolves lower-case: one spelling of the team for every write and count', async () => {
  assert.deepStrictEqual((await run('ENG', team({id: TEAM.toUpperCase()}))).r, {ok: true, team: TEAM});
});

test('a setting not of a key\'s shape is refused with no call', async () => {
  for (const setting of ['', 'Eng Team', 'ENG-1', 'C'.repeat(17), 'ENGK', 'ENGİ', null, 42]) {
    const {r, calls} = await run(setting, team());
    assert.deepStrictEqual([r, calls], [{ok: false, why: 'team'}, 0], String(setting));
  }
});

test('any answer but one object whose key matches and whose id is a uuid is a refusal', async () => {
  const cases = [
    ['another key', team({key: 'CHT3'})],
    ['a prefix', team({key: 'CHT'})],
    ['a longer key', team({key: 'ENG2'})],
    ['a non-ASCII fold (Kelvin sign)', team({key: 'ENGK'}), 'ENGK'],
    ['fullwidth letters', team({key: 'ＥＮＧ'})],
    ['no key', team({key: undefined})],
    ['a key that is not text', team({key: 7})],
    ['no id', team({id: undefined})],
    ['an id that is not a uuid', team({id: 'ENG'})],
    ['a uuid with more around it', team({id: ` ${TEAM}`})],
    ['a list', [team()]],
    ['null', null],
    ['isError', {isError: true, content: [{type: 'text', text: 'Team not found'}]}]
  ];
  for (const [what, answer, setting = 'ENG'] of cases) {
    const {r, calls} = await run(setting, answer);
    assert.deepStrictEqual([r, calls], [{ok: false, why: 'team'}, 1], what);
  }
});

test('an answer that is not JSON is a refusal too', async () => {
  const s = makeStandIn({linear: () => ({content: [{type: 'text', text: 'Team ENG'}]}), sentry: () => ok({}), clock: () => 0});
  assert.deepStrictEqual(await resolveTeam(s.ctx, 'ENG'), {ok: false, why: 'team'});
});

test('a made issue is in the team only when its teamId is the uuid; none is a mismatch', () => {
  assert.strictEqual(madeInTeam({teamId: TEAM}, TEAM), true);
  assert.strictEqual(madeInTeam({teamId: TEAM.toUpperCase()}, TEAM), true);
  for (const made of [{teamId: 'a1b2c3d4-0000-4000-8000-0123456789ac'}, {}, {teamId: null}, {teamId: ''}, {team: TEAM}, null, {teamId: [TEAM]}]) {
    assert.strictEqual(madeInTeam(made, TEAM), false, JSON.stringify(made));
  }
});

// Linear not answering is not "the team wasn't found". A call that throws (the
// transport failed, the cutoff passed) is why 'linear'; Linear's own isError ("Team not found") and
// every answer the module can't use stay why 'team' (pinned above).
test('a call that throws is why linear, never why team', async () => {
  for (const e of [new Error('connect ECONNREFUSED'), Object.assign(new Error('past the cutoff'), {code: 'PAST'})]) {
    const {r, calls, s} = await run('ENG', e);
    assert.deepStrictEqual([r, calls], [{ok: false, why: 'linear'}, 1], e.message);
    assert.strictEqual(s.violations.length, 0, 'the call was in the table: the throw was the answer');
  }
});

test('a 429 on get_team is why team for the team action, and why rate for the write tools\' lookup', async () => {
  const limited = {isError: true, content: [{type: 'text', text: JSON.stringify({status: 429})}]};
  assert.deepStrictEqual((await run('ENG', limited)).r, {ok: false, why: 'team'});
  const s = makeStandIn({linear: () => limited, sentry: () => ok({}), clock: () => 0, settings: {'ch-access-linear': {linearTeam: 'ENG'}}});
  assert.deepStrictEqual(await settingTeam(s.ctxOf('ch-access-linear')), {ok: false, why: 'rate'});
});
