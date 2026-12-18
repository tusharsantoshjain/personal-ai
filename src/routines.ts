import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Config } from './config.ts';
import { vaultFolder } from './config.ts';
import { isWorkingDay } from './desk.ts';
import { RealGh, type GhClient } from './gh.ts';
import { lintVault } from './lint.ts';
import { rebuildNow } from './now.ts';
import { writeCopilotInstructions } from './copilot.ts';
import { loadSnapshot, runDigest } from './prs.ts';
import { computeStats, formatStats } from './stats.ts';
import { runSyncs, SYNC_NAMES } from './sync/index.ts';
import { formatSyncReport, type SyncReport } from './sync/report.ts';
import { promoteDaily } from './promote.ts';
import {
  launchAgentsDir,
  loggedRuns,
  problemText,
  routineLabel,
  routineLogPath,
  ROUTINES,
  withStreaks,
  type RoutineName,
  type RoutineProblem,
} from './schedule.ts';
import { localDay, localStamp } from './timeline.ts';
import { readVaultFile, upsertNote, writeIfChanged } from './vault.ts';

export interface Exec {
  (
    cmd: string,
    args: string[],
    opts?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> },
  ): { code: number; stdout: string; stderr: string };
}
export interface RoutineDeps {
  exec: Exec;
  gh: GhClient;
  now: Date;
  notify: (title: string, text: string) => void;
  /** Blocking wait; tests pass a fake. */
  sleep?: (ms: number) => void;
}

export const realExec: Exec = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env && { ...process.env, ...opts.env },
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 15 * 60_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? (r.error ? String(r.error) : '') };
};

export const realDeps = (): RoutineDeps => ({
  exec: realExec,
  gh: new RealGh(),
  now: new Date(),
  notify: (title, text) => {
    try {
      execFileSync('osascript', [
        '-e',
        `display notification ${JSON.stringify(text.slice(0, 200))} with title ${JSON.stringify(title)}`,
      ]);
    } catch {
      /* no GUI */
    }
  },
});

const DAILY_SEED = (day: string) =>
  `---\ntype: daily\ndate: "${day}"\n---\n# ${day}\n\n## What happened\n\n## Completed\n\n## Decisions\n\n## Blockers\n\n## Follow-ups\n\n## New knowledge\n\n## KPI evidence\n\n## Tomorrow\n`;

function dailyNote(cfg: Config, now: Date): { rel: string; day: string } {
  const day = localDay(cfg, now);
  const rel = `${vaultFolder(cfg, 'daily')}/${day}.md`;
  if (!readVaultFile(cfg.paths.vault, rel)) writeIfChanged(cfg.paths.vault, rel, DAILY_SEED(day));
  return { rel, day };
}

const wait = (d: RoutineDeps, ms: number) =>
  (d.sleep ?? ((t) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, t)))(ms);

/** launchd runs a missed job on wake, often before Wi-Fi is back: wait up to 2 minutes for GitHub to answer. */
function waitForNetwork(d: RoutineDeps): boolean {
  for (let i = 0; i < 12; i++) {
    if (d.exec('curl', ['-sS', '-o', '/dev/null', '--max-time', '5', 'https://api.github.com']).code === 0) return true;
    wait(d, 10_000);
  }
  return false;
}

function claude(cfg: Config, d: RoutineDeps, prompt: string, extra: string[] = []): { ok: boolean; text: string } {
  const run = () =>
    d.exec('claude', ['-p', prompt, '--output-format', 'text', ...extra], {
      cwd: cfg.paths.workspace,
      timeoutMs: 20 * 60_000,
      // its session-start check would report this very run as missed: it is logged only after it ends
      env: { PAI_ROUTINE: '1' },
    });
  let r = run();
  // Claude Code refuses to start for a few seconds while it loads the organization's settings; one retry covers it
  if (r.code !== 0 && /still loading/i.test(r.stderr + r.stdout)) {
    wait(d, 30_000);
    r = run();
  }
  return { ok: r.code === 0, text: (r.code === 0 ? r.stdout : r.stderr || r.stdout).trim() };
}

/** Why a claude run failed, in plain words: the usage limit and its reset time, or the first line it printed. */
export function claudeFailure(text: string): string {
  const limit = /hit your (\w+ )?limit(?:\s*·\s*(resets [^\n]+))?/i.exec(text);
  if (limit) return `Claude ${limit[1] ?? ''}usage limit reached${limit[2] ? `, ${limit[2].trim()}` : ''}`;
  return text.split('\n')[0]!.slice(0, 200) || 'claude failed with no output';
}

/** A log line the desk, the notification and the session brief read back. The text before its first ": " names what failed. */
const problem = (text: string) => `problem: ${text}`;

const syncProblems = (reports: SyncReport[]) =>
  reports
    // "no tracker dumps" is expected on most days
    .filter((r) => r.name !== 'tracker' && r.errors.length)
    .map((r) =>
      problem(`${r.name} sync: ${r.errors.length} error${r.errors.length > 1 ? 's' : ''}, first: ${r.errors[0]}`),
    );

/** Commit everything in the vault repo, and push when the vault has a remote. Returns what happened, for the log. */
function commitVault(cfg: Config, d: RoutineDeps, message: string): string {
  if (!existsSync(join(cfg.paths.vault, '.git'))) return 'skipped (not a git repo)';
  const git = (...args: string[]) => d.exec('git', ['-C', cfg.paths.vault, ...args]);
  const st = git('status', '--porcelain');
  if (st.code !== 0) return `failed: ${st.stderr.trim().slice(0, 200)}`;
  if (!st.stdout.trim()) return 'nothing to commit';
  const add = git('add', '-A');
  const c = add.code === 0 ? git('commit', '-q', '-m', message) : add;
  if (c.code !== 0) return `failed: ${(c.stderr || c.stdout).trim().slice(0, 200)}`;
  if (!git('remote').stdout.trim()) return 'committed';
  const push = git('push', '-q');
  return push.code === 0 ? 'committed and pushed' : `committed; push failed: ${push.stderr.trim().slice(0, 200)}`;
}

export interface RoutineResult {
  name: RoutineName;
  skipped?: string;
  lines: string[];
  problems: RoutineProblem[];
}

/** What a routine did, for the log, and the notification text when nothing went wrong. */
interface StepResult {
  lines: string[];
  note: string;
}

/** PR digest, Now.md and a model-written brief in the daily note. */
function runBrief(cfg: Config, d: RoutineDeps): StepResult {
  const lines: string[] = [];
  const digest = runDigest(cfg, d.gh);
  rebuildNow(cfg);
  lines.push(`prs: ${digest.prs.length} open, ${digest.prs.filter((p) => p.needs.length).length} need action`);
  if (digest.errors.length)
    lines.push(
      problem(
        `PR digest: ${digest.errors.length} error${digest.errors.length > 1 ? 's' : ''}, first: ${digest.errors[0]}`,
      ),
    );
  const reply = claude(cfg, d, 'What needs my attention?');
  const { rel } = dailyNote(cfg, d.now);
  upsertNote(cfg.paths.vault, rel, {
    blockId: 'brief',
    block: `## Morning brief (${localStamp(cfg, d.now).slice(11)})\n\n${reply.ok ? reply.text : `Brief failed: ${reply.text.slice(0, 300)}`}`,
  });
  lines.push(reply.ok ? `brief written to ${rel}` : problem(`brief: ${claudeFailure(reply.text)}`));
  const firstBullet = reply.text
    .split('\n')
    .find((l) => l.trim().startsWith('-'))
    ?.replace(/^\s*-\s*/, '');
  return { lines, note: firstBullet ?? 'Ready in the daily note' };
}

/** All syncs, Now.md, lint, a model-drafted daily note, promotion to ticket and repo notes, and a vault commit. */
function runEod(cfg: Config, d: RoutineDeps): StepResult {
  const lines: string[] = [];
  const reports = runSyncs(cfg, SYNC_NAMES, { gh: d.gh, fetch: true });
  for (const r of reports) lines.push(...formatSyncReport(r.name === 'tracker' ? { ...r, errors: [] } : r, 5));
  lines.push(...syncProblems(reports));
  runDigest(cfg, d.gh);
  rebuildNow(cfg);
  const copilot = writeCopilotInstructions(cfg);
  if (copilot.path) lines.push(`copilot instructions: ${copilot.changed ? 'updated' : 'unchanged'}`);
  const findings = lintVault(cfg);
  lines.push(`lint: ${findings.length} findings`);
  const { rel, day } = dailyNote(cfg, d.now);
  const reply = claude(
    cfg,
    d,
    `End of day for ${day}. Fill the daily note ${cfg.paths.vault}/${rel}: What happened, Completed, Decisions, Blockers, Follow-ups, New knowledge, KPI evidence, Tomorrow, from \`pai timeline show --days 1\`, \`pai standup\` and Now.md. Keep the "Morning brief" block. Use simple everyday English, links to notes, no em dashes. Do not commit, push, post or message anyone.`,
    ['--permission-mode', 'acceptEdits'],
  );
  lines.push(reply.ok ? 'daily note drafted' : problem(`daily note: ${claudeFailure(reply.text)}`));
  if (reply.ok) {
    const promoted = promoteDaily(cfg, rel, day);
    lines.push(`promote: ${promoted.tickets} ticket lines, ${promoted.repos} repo traps`);
  }
  const committed = commitVault(cfg, d, `EOD ${day}`);
  lines.push(/failed/.test(committed) ? problem(`vault commit: ${committed}`) : `vault commit: ${committed}`);
  return { lines, note: `Daily note ready; vault ${committed}. Lint: ${findings.length}` };
}

/** Vault lint, stale PRs and usage into the Weekly Check dashboard. */
function runWeekly(cfg: Config, d: RoutineDeps): StepResult {
  const lines: string[] = [];
  const findings = lintVault(cfg);
  const snap = loadSnapshot(cfg);
  const stale = (snap?.prs ?? []).filter(
    (p) => p.role === 'author' && (p.staleDays >= cfg.github.stale_days || p.needs.length),
  );
  const stats = formatStats(computeStats(cfg, 7, d.now.getTime()));
  const block = [
    `Week ending ${localDay(cfg, d.now)}`,
    '',
    `### Vault lint: ${findings.length} finding(s)`,
    ...findings.slice(0, 20).map((f) => `- ${f.path}: ${f.rule}: ${f.message}`),
    '',
    `### Stale or blocked PRs: ${stale.length}`,
    ...stale.map((p) => `- [[PR-${p.repo}-${p.number}]] ${p.staleDays}d, ${p.needs.join('; ') || 'no activity'}`),
    '',
    '### Usage (7 days)',
    stats,
  ].join('\n');
  upsertNote(cfg.paths.vault, `${vaultFolder(cfg, 'dashboard')}/Weekly Check.md`, {
    data: { type: 'dashboard' },
    blockId: 'weekly',
    block,
    title: 'Weekly Check',
  });
  lines.push(`weekly: ${findings.length} lint findings, ${stale.length} stale PRs`);
  return { lines, note: `${findings.length} lint findings, ${stale.length} stale PRs` };
}

const ROUTINE_STEPS: Record<RoutineName, (cfg: Config, d: RoutineDeps) => StepResult> = {
  brief: runBrief,
  eod: runEod,
  weekly: runWeekly,
};
const WORKING_DAY_ONLY: readonly RoutineName[] = ['brief', 'eod'];
const NEEDS_NETWORK: readonly RoutineName[] = ['brief', 'eod'];
const TITLES: Record<RoutineName, string> = { brief: 'Morning brief', eod: 'End of day', weekly: 'Weekly check' };

/** Run one routine and notify: its usual note, or its problems (with repeats marked) when something went wrong. */
export function runRoutine(cfg: Config, name: RoutineName, d: RoutineDeps): RoutineResult {
  if (WORKING_DAY_ONLY.includes(name) && !isWorkingDay(cfg, d.now))
    return { name, skipped: 'not a working day', lines: [], problems: [] };
  const offline = NEEDS_NETWORK.includes(name) && !waitForNetwork(d);
  const step = ROUTINE_STEPS[name](cfg, d);
  const note = step.note;
  const lines = [
    ...(offline ? [problem('network: GitHub still unreachable after waiting 2 minutes')] : []),
    ...step.lines,
  ];
  const thisRun = lines.filter((l) => l.startsWith('problem: ')).map((l) => l.slice(9));
  // this run is not in the log yet: the CLI writes it after
  const problems = withStreaks([...loggedRuns(cfg, name), { day: localDay(cfg, d.now), problems: thisRun }]);
  if (!problems.length) d.notify(TITLES[name], note);
  else
    d.notify(
      `${TITLES[name]}: ${problems.length} problem${problems.length > 1 ? 's' : ''}`,
      problems.map(problemText).join('; '),
    );
  return { name, lines, problems };
}

export function plist(cfg: Config, name: RoutineName, nodeBin: string): string {
  const r = ROUTINES[name];
  const intervals = r.weekdays
    .map(
      (w) =>
        `    <dict><key>Weekday</key><integer>${w}</integer><key>Hour</key><integer>${r.hour}</integer><key>Minute</key><integer>${r.minute}</integer></dict>`,
    )
    .join('\n');
  const log = routineLogPath(cfg, name);
  const path = [dirname(nodeBin), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(':');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${routineLabel(name)}</string>
  <key>ProgramArguments</key>
  <array><string>${join(cfg.paths.assistant_repo, 'bin', 'pai')}</string><string>routine</string><string>${name}</string><string>--if-due</string></array>
  <key>WorkingDirectory</key><string>${cfg.paths.workspace}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${path}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>StartCalendarInterval</key>
  <array>
${intervals}
  </array>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
</dict>
</plist>
`;
}

export function installRoutines(
  cfg: Config,
  exec: Exec = realExec,
  nodeBin = process.execPath,
  dir = launchAgentsDir(),
): string[] {
  const out: string[] = [];
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(cfg.paths.logs_dir, 'routines'), { recursive: true });
  const uid = String(process.getuid?.() ?? 501);
  for (const name of Object.keys(ROUTINES) as RoutineName[]) {
    const file = join(dir, `${routineLabel(name)}.plist`);
    exec('launchctl', ['bootout', `gui/${uid}`, file]);
    writeFileSync(file, plist(cfg, name, nodeBin));
    const r = exec('launchctl', ['bootstrap', `gui/${uid}`, file]);
    out.push(`${name}: ${r.code === 0 ? 'loaded' : `load failed: ${r.stderr.trim()}`} (${ROUTINES[name].what})`);
  }
  return out;
}

export function uninstallRoutines(exec: Exec = realExec, dir = launchAgentsDir()): string[] {
  const uid = String(process.getuid?.() ?? 501);
  return (Object.keys(ROUTINES) as RoutineName[]).map((name) => {
    const file = join(dir, `${routineLabel(name)}.plist`);
    if (!existsSync(file)) return `${name}: not installed`;
    exec('launchctl', ['bootout', `gui/${uid}`, file]);
    rmSync(file);
    return `${name}: removed`;
  });
}
