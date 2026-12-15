import { execFileSync } from 'node:child_process';

export interface GitOptions {
  input?: string;
  timeoutMs?: number;
}

/** Run git in `cwd` and return its output without the trailing newline. Throws when git fails. */
/**
 * `-c` options so git signs in to GitHub as `login` over https, whichever gh account is active.
 * gh's own helper hands git the active account's token, which cannot see another org's private repos.
 */
export function asGithubUser(login: string): string[] {
  if (!/^[A-Za-z0-9-]+$/.test(login)) throw new Error(`not a GitHub login: "${login}"`);
  const helper = `!f() { echo username=x-access-token; echo "password=$(gh auth token --user ${login})"; }; f`;
  return ['-c', 'credential.helper=', '-c', `credential.helper=${helper}`];
}

/** Git's own reason for a failed run: its first `fatal:` or `error:` line, else the last line it printed. */
export function gitReason(e: unknown): string {
  const lines = String((e as { stderr?: unknown }).stderr ?? '')
    .trim()
    .split('\n');
  return lines.find((l) => /^(fatal|error):/.test(l)) ?? lines.at(-1) ?? '';
}

export function runGit(cwd: string, args: string[], { input, timeoutMs = 120_000 }: GitOptions = {}): string {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      input,
      timeout: timeoutMs,
      maxBuffer: 256 * 1024 * 1024,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    }).trimEnd();
  } catch (e) {
    // reports keep only the first line, so git's reason goes there
    const why = gitReason(e);
    if (why) (e as Error).message = `${(e as Error).message.split('\n')[0]}: ${why}`;
    throw e;
  }
}

/** Like runGit, but undefined when git fails (not a repo, unknown ref, timeout). */
export function tryGit(cwd: string, args: string[], options?: GitOptions): string | undefined {
  try {
    return runGit(cwd, args, options);
  } catch {
    return undefined;
  }
}
