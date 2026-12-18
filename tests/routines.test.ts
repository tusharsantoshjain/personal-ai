import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  claudeFailure,
  installRoutines,
  plist,
  runRoutine,
  uninstallRoutines,
  type Exec,
  type RoutineDeps,
} from '../src/routines.ts';
import { lastRunProblems, routineLogPath } from '../src/schedule.ts';
import { FakeGh, tmpEnv } from './helpers.ts';

const MON = new Date('2026-10-19T04:00:00Z'); // 09:30 IST Monday
const SAT = new Date('2026-10-17T04:00:00Z');

function deps(now: Date, vaultHasRemote = false) {
  const calls: string[][] = [];
  const notes: string[] = [];
  const exec: Exec = (cmd, args) => {
    calls.push([cmd, ...args]);
    return {
      code: 0,
      stdout: args.at(-1) === 'remote' ? (vaultHasRemote ? 'origin' : '') : 'Needs attention\n- api#2: Fix failing CI',
      stderr: '',
    };
  };
  const gh = new FakeGh((args) => (args[0] === 'search' ? [] : null));
  const d: RoutineDeps = { exec, gh, now, notify: (t, x) => notes.push(`${t}: ${x}`) };
  return { d, calls, notes };
}

test('brief retries once when Claude Code is still loading its settings', () => {
  const { cfg } = tmpEnv();
  const { d, calls } = deps(MON);
  let first = true;
  d.sleep = (ms) => calls.push(['sleep', String(ms)]);
  const exec = d.exec;
  d.exec = (cmd, args, opts) => {
    if (cmd === 'claude' && first) {
      first = false;
      calls.push([cmd, ...args]);
      return { code: 1, stdout: '', stderr: 'Claude Code is still loading your organization settings.' };
    }
    return exec(cmd, args, opts);
  };
  assert.match(runRoutine(cfg, 'brief', d).lines.join('\n'), /brief written/);
  assert.deepEqual(
    calls.map((c) => c[0]).filter((c) => c !== 'curl'),
    ['claude', 'sleep', 'claude'],
  );
});

test('brief and eod wait for the network after a wake, and say so when it never comes back', () => {
  const { cfg } = tmpEnv();
  const { d, calls } = deps(MON);
  let down = 2;
  d.sleep = (ms) => calls.push(['sleep', String(ms)]);
  const exec = d.exec;
  d.exec = (cmd, args, opts) =>
    cmd === 'curl' && down-- > 0 ? { code: 7, stdout: '', stderr: '' } : exec(cmd, args, opts);
  assert.ok(!runRoutine(cfg, 'brief', d).lines.some((l) => l.includes('network')));
  assert.equal(calls.filter((c) => c[0] === 'sleep').length, 2);

  const off = deps(MON);
  off.d.sleep = () => {};
  const offExec = off.d.exec;
  off.d.exec = (cmd, args, opts) => (cmd === 'curl' ? { code: 7, stdout: '', stderr: '' } : offExec(cmd, args, opts));
  const r = runRoutine(cfg, 'eod', off.d);
  assert.equal(r.lines[0], 'problem: network: GitHub still unreachable after waiting 2 minutes');
  assert.ok(r.problems.some((p) => p.text.startsWith('network:')));
});

test('routine Claude runs are marked so the session-start hook does not report the routine as missed', () => {
  const { cfg } = tmpEnv();
  const { d } = deps(MON);
  const env: (Record<string, string> | undefined)[] = [];
  const exec = d.exec;
  runRoutine(cfg, 'brief', {
    ...d,
    exec: (cmd, args, opts) => (cmd === 'claude' && env.push(opts?.env), exec(cmd, args, opts)),
  });
  assert.deepEqual(env, [{ PAI_ROUTINE: '1' }], 'the session-start hook can tell a routine started it');
});

test('brief writes the answer into the daily note and notifies; skips non-working days', () => {
  const { cfg } = tmpEnv();
  const { d, calls, notes } = deps(MON);
  const r = runRoutine(cfg, 'brief', d);
  assert.equal(r.skipped, undefined);
  assert.deepEqual(calls[0]![0], 'curl', 'waits for the network first');
  assert.deepEqual(calls[1]!.slice(0, 3), ['claude', '-p', 'What needs my attention?']);
  const note = readFileSync(join(cfg.paths.vault, '21-Timeline/Daily/2026-10-19.md'), 'utf8');
  assert.match(note, /## Morning brief \(\d\d:\d\d\)\n\nNeeds attention\n- api#2: Fix failing CI/);
  assert.match(note, /## Tomorrow/);
  assert.deepEqual(notes, ['Morning brief: api#2: Fix failing CI']);
  runRoutine(cfg, 'brief', d);
  assert.equal(
    (readFileSync(join(cfg.paths.vault, '21-Timeline/Daily/2026-10-19.md'), 'utf8').match(/Morning brief/g) ?? [])
      .length,
    1,
    're-run replaces, never duplicates',
  );
  const sat = deps(SAT);
  assert.equal(runRoutine(cfg, 'brief', sat.d).skipped, 'not a working day');
  assert.equal(sat.calls.length, 0);
});

test('eod drafts the daily note (the model never commits), then commits the vault itself and pushes only when it has a remote', () => {
  const { cfg } = tmpEnv();
  const { d, calls } = deps(MON);
  const r = runRoutine(cfg, 'eod', d);
  assert.ok(r.lines.some((l) => l.startsWith('lint:')));
  const c = calls.find((x) => x[0] === 'claude')!;
  assert.ok(c.includes('acceptEdits'));
  assert.match(c[2]!, /Do not commit, push, post or message anyone/);
  assert.ok(r.lines.includes('vault commit: skipped (not a git repo)'));
  assert.ok(!calls.some((x) => x[0] === 'git'));

  mkdirSync(join(cfg.paths.vault, '.git'));
  const g = deps(MON);
  const r2 = runRoutine(cfg, 'eod', g.d);
  const git = g.calls.filter((x) => x[0] === 'git').map((x) => x.slice(3).join(' '));
  assert.deepEqual(git, ['status --porcelain', 'add -A', 'commit -q -m EOD 2026-10-19', 'remote']);
  assert.ok(r2.lines.includes('vault commit: committed'));
  const withRemote = deps(MON, true);
  assert.ok(runRoutine(cfg, 'eod', withRemote.d).lines.includes('vault commit: committed and pushed'));
  assert.equal(
    withRemote.calls
      .filter((x) => x[0] === 'git')
      .at(-1)!
      .slice(3)
      .join(' '),
    'push -q',
  );
});

test('claude failures say the usage limit and its reset time in plain words', () => {
  assert.equal(
    claudeFailure("You've hit your weekly limit · resets Nov 19 at 7:30pm (Asia/Calcutta)"),
    'Claude weekly usage limit reached, resets Nov 19 at 7:30pm (Asia/Calcutta)',
  );
  assert.equal(claudeFailure("You've hit your limit"), 'Claude usage limit reached');
  assert.equal(claudeFailure('boom\nstack'), 'boom');
});

test('eod problems go to the log and the notification; one that repeats 3 runs says since when', () => {
  const { cfg } = tmpEnv();
  const log = routineLogPath(cfg, 'eod');
  mkdirSync(join(cfg.paths.logs_dir, 'routines'), { recursive: true });
  writeFileSync(
    log,
    [
      '2026-10-14 19:04 routine eod',
      '  problem: daily note: Claude weekly usage limit reached',
      '2026-10-15 19:04 routine eod',
      '  daily note drafted',
      '2026-10-16 19:04 routine eod',
      '  problem: daily note: Claude weekly usage limit reached',
      '2026-10-17 19:04 routine eod skipped: not a working day',
      '2026-10-17 19:04 routine eod',
      '  problem: daily note: something else',
      '',
    ].join('\n'),
  );
  const { d, notes } = deps(MON);
  const exec = d.exec;
  d.exec = (cmd, args, opts) =>
    cmd === 'claude'
      ? { code: 1, stdout: '', stderr: "You've hit your weekly limit · resets 7:30pm (Asia/Calcutta)" }
      : exec(cmd, args, opts);
  const r = runRoutine(cfg, 'eod', d);
  assert.ok(r.lines.includes('problem: daily note: Claude weekly usage limit reached, resets 7:30pm (Asia/Calcutta)'));
  const daily = r.problems.find((p) => p.text.startsWith('daily note'))!;
  assert.equal(daily.since, '2026-10-16', 'a clean run breaks a streak; a skipped run does not');
  assert.match(
    notes.at(-1)!,
    /^End of day: \d problems?: .*daily note: Claude weekly usage limit reached, resets 7:30pm \(Asia\/Calcutta\) \(every run since 2026-10-16\)/,
  );
  // the desk reads the same back from the log once the CLI has written the run
  writeFileSync(
    log,
    readFileSync(log, 'utf8') + `2026-10-19 19:04 routine eod\n${r.lines.map((l) => `  ${l}`).join('\n')}\n`,
  );
  assert.deepEqual(lastRunProblems(cfg, 'eod'), r.problems);
});

test('weekly writes the check note without calling the model', () => {
  const { cfg } = tmpEnv();
  const { d, calls } = deps(new Date('2026-10-23T12:30:00Z'));
  runRoutine(cfg, 'weekly', d);
  assert.equal(calls.length, 0);
  const note = readFileSync(join(cfg.paths.vault, '01-Dashboard/Weekly Check.md'), 'utf8');
  assert.match(note, /### Vault lint: \d+ finding/);
  assert.match(note, /### Usage \(7 days\)/);
});

test('launchd plists run weekdays at the set time and install and uninstall cleanly', () => {
  const { cfg } = tmpEnv();
  const p = plist(cfg, 'brief', '/x/node/bin/node');
  assert.match(p, /<string>com\.personal-ai\.brief<\/string>/);
  assert.equal((p.match(/<key>Weekday<\/key>/g) ?? []).length, 5);
  assert.match(p, /<key>Hour<\/key><integer>9<\/integer><key>Minute<\/key><integer>30<\/integer>/);
  assert.match(p, /<string>\/x\/node\/bin:\/opt\/homebrew\/bin/);
  assert.equal((plist(cfg, 'weekly', '/n').match(/<key>Weekday<\/key><integer>5<\/integer>/g) ?? []).length, 1);
  const dir = mkdtempSync(join(tmpdir(), 'la-'));
  const calls: string[][] = [];
  const exec: Exec = (cmd, args) => {
    calls.push([cmd, ...args]);
    return { code: 0, stdout: '', stderr: '' };
  };
  const out = installRoutines(cfg, exec, '/n', dir);
  assert.equal(out.length, 3);
  assert.ok(existsSync(join(dir, 'com.personal-ai.eod.plist')));
  assert.equal(calls.filter((c) => c[1] === 'bootstrap').length, 3);
  assert.deepEqual(uninstallRoutines(exec, dir), ['brief: removed', 'eod: removed', 'weekly: removed']);
  assert.ok(!existsSync(join(dir, 'com.personal-ai.eod.plist')));
});
