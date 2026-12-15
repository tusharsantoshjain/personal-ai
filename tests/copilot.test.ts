import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { writeCopilotInstructions } from '../src/copilot.ts';
import { tmpEnv } from './helpers.ts';

function put(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

test('copilot: profile, deduped feedback memories, live ADRs and policies, skipped when not configured', () => {
  const { cfg, root } = tmpEnv();
  assert.deepEqual(writeCopilotInstructions(cfg), { changed: false });

  const v = cfg.paths.vault;
  const mem = join(v, cfg.vault.memory_folder);
  put(cfg.paths.profile, '# Profile\n\n## Branching\n- never push develop\n\n## Extras\n- /desk pane\n');
  const fb = (name: string, body: string) =>
    `---\nname: ${name}\nmetadata:\n  type: feedback\n---\n\n${body}\n\nRelated: [[x]]\n`;
  put(join(mem, 'repo-style.md'), fb('repo-style', 'Match the repo style.'));
  put(join(mem, 'repo-style--web.md'), fb('repo-style', 'Older copy.'));
  put(join(mem, 'aws.md'), '---\nname: aws\nmetadata:\n  type: reference\n---\n\nProfiles.\n');
  put(
    join(v, '07-Decisions/ADR-2 Vitest.md'),
    '---\nstatus: accepted\n---\n# ADR-2\n\n## Decision\nUse Vitest\ndirectly.\n\n## Why\nx\n',
  );
  put(join(v, '07-Decisions/ADR-1 Old.md'), '---\nstatus: superseded\n---\n# ADR-1\n\n## Decision\nOld.\n');
  put(join(v, '07-Decisions/ADR-3 Draft.md'), '---\nstatus: proposed\n---\n# ADR-3\n\n## Context\nTBD\n');
  put(join(v, '15-Policies/Small.md'), '# Small\n\n## Rule\nNo dashes.\n');
  put(join(v, '15-Policies/Big.md'), `# Big\n\n${'x'.repeat(4000)}\n`);

  cfg.paths.copilot_instructions = join(root, 'copilot', 'copilot-instructions.md');
  assert.equal(writeCopilotInstructions(cfg).changed, true);
  const text = readFileSync(cfg.paths.copilot_instructions, 'utf8');
  assert.match(text, /## Profile: Branching\n- never push develop/);
  assert.doesNotMatch(text, /desk pane|Older copy|Profiles\.|Related:|Old\./);
  assert.match(text, /### repo-style\nMatch the repo style\./);
  assert.match(text, /- ADR-2 Vitest: Use Vitest directly\./);
  assert.doesNotMatch(text, /ADR-3/, 'an ADR without a Decision section is left out');
  assert.match(text, /### Small\n#### Rule\nNo dashes\./);
  assert.match(text, new RegExp(`### Big\\nRead ${v}/15-Policies/Big\\.md`));
  assert.equal(writeCopilotInstructions(cfg).changed, false);
});
