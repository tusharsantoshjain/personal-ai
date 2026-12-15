import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { asGithubUser } from '../src/git.ts';
import { githubSignInChecks } from '../src/setup.ts';
import { syncCommits } from '../src/sync/commits.ts';
import { readEvents } from '../src/timeline.ts';
import { writeVaultFile } from '../src/vault.ts';
import { tmpEnv } from './helpers.ts';

test('commit sync assigns branches, links PRs, marks merged, and is idempotent', () => {
  const env = tmpEnv((raw) => {
    raw.people.aliases['jane@acme.com'] = 'Jane Doe';
    raw.github.since = '2020-01-01';
  });
  const { cfg, root } = env;
  const g = (cwd: string, ...a: string[]) =>
    execFileSync('git', ['-C', cwd, ...a], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_EMAIL: 'jane@acme.com',
        GIT_AUTHOR_NAME: 'Jane',
        GIT_COMMITTER_EMAIL: 'jane@acme.com',
        GIT_COMMITTER_NAME: 'Jane',
      },
    });
  const bare = join(root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'develop', bare]);
  const repo = join(cfg.paths.workspace, 'api');
  mkdirSync(repo, { recursive: true });
  g(repo, 'init', '-q', '-b', 'develop');
  g(repo, 'remote', 'add', 'origin', bare);
  const commit = (msg: string) => {
    writeFileSync(join(repo, 'f.txt'), msg);
    g(repo, 'add', 'f.txt');
    g(repo, 'commit', '-q', '-m', msg);
  };
  commit('ACME-1: Base work');
  g(repo, 'push', '-q', 'origin', 'develop');
  g(repo, 'checkout', '-q', '-b', 'feature/orf');
  commit('Add ORF grid');
  commit('Fix ORF timer');
  g(repo, 'push', '-q', 'origin', 'feature/orf');
  g(repo, 'checkout', '-q', 'develop');
  execFileSync('git', ['-C', repo, 'commit', '-q', '--allow-empty', '-m', 'Someone else'], {
    env: {
      ...process.env,
      GIT_AUTHOR_EMAIL: 'x@y.com',
      GIT_AUTHOR_NAME: 'X',
      GIT_COMMITTER_EMAIL: 'x@y.com',
      GIT_COMMITTER_NAME: 'X',
    },
  });
  g(repo, 'push', '-q', 'origin', 'develop');
  g(repo, 'fetch', '-q', 'origin');
  writeVaultFile(cfg.paths.vault, '11-PRs/PR-api-9.md', '---\ntype: pr\nbranch: feature/orf\n---\n# x\n');
  const rep = syncCommits(cfg);
  assert.deepEqual(rep.errors, []);
  const note = readFileSync(join(cfg.paths.vault, '95-Sources/Git/api.md'), 'utf8');
  assert.match(note, /3 commits by Jane Doe/);
  assert.match(note, /\| `feature\/orf` \| 2 \| .* \| 0\/2 \| \[\[PR-api-9\]\] \|/);
  assert.match(note, /\| `develop` \| 1 \| .* \| 1\/1 \| none \|/);
  assert.doesNotMatch(note, /Someone else/);
  const evs = readEvents(cfg, { sinceDays: 99999, type: 'commits' });
  assert.ok(
    evs.some(
      (e) => /api feature\/orf: 2 commits: Add ORF grid; Fix ORF timer/.test(e.title) && e.links.includes('PR-api-9'),
    ),
  );
  const again = syncCommits(cfg);
  assert.equal(again.notes + again.events, 0);
  // fetch fails with an unreachable remote, unless the repo opts out of fetching
  g(repo, 'remote', 'set-url', 'origin', join(root, 'gone.git'));
  assert.match(syncCommits(cfg, { fetch: true }).errors.join(), /api: Command failed: .*fetch/);
  cfg.repositories.find((r) => r.name === 'api')!.fetch = false;
  assert.deepEqual(syncCommits(cfg, { fetch: true }).errors, []);
});

test('git signs in to GitHub as the named account, not the active one', () => {
  const { root } = tmpEnv();
  const bin = join(root, 'bin');
  mkdirSync(bin);
  // a fake gh: each account's token is "token-<login>"
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\n[ "$1 $2 $3" = "auth token --user" ] && echo "token-$4"\n', {
    mode: 0o755,
  });
  const fill = execFileSync('git', [...asGithubUser('work-login'), 'credential', 'fill'], {
    input: 'url=https://github.com/acme/api.git\n\n',
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, GIT_TERMINAL_PROMPT: '0' },
  });
  assert.match(fill, /^password=token-work-login$/m);
  assert.throws(() => asGithubUser('x; rm -rf ~'), /not a GitHub login/);
});

test('doctor checks that each GitHub account can read a repo of its org', () => {
  const { cfg, root } = tmpEnv((raw) => {
    raw.github.accounts = [
      { login: 'work-login', orgs: ['acme'] },
      { login: 'other-login', orgs: ['nobody'] },
    ];
  });
  const bare = join(root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', bare]);
  const repo = join(cfg.paths.workspace, 'api');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['-C', repo, 'init', '-q']);
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', bare]);
  cfg.repositories = [{ name: 'api', path: 'api', org: 'acme', project: 'x', stack: 'x', default_branch: 'main' }];
  const [work, other] = githubSignInChecks(cfg);
  assert.deepEqual(work, { name: 'github sign-in work-login', status: 'ok', detail: 'reads api' });
  assert.equal(other!.status, 'warn');
  execFileSync('git', ['-C', repo, 'remote', 'set-url', 'origin', join(root, 'gone.git')]);
  const failed = githubSignInChecks(cfg)[0]!;
  assert.equal(failed.status, 'fail');
  assert.match(failed.detail, /^api: fatal: .*gone\.git/);
});
