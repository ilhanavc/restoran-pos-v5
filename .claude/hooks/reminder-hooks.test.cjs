// Black-box tests for the reminder hooks (node:test, no dependencies).
// Run: node --test .claude/hooks/reminder-hooks.test.cjs
// PreToolUse plain stdout never reaches the model; reminders must be JSON additionalContext.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const COMMIT_HOOK = path.join(__dirname, 'commit-format-reminder.cjs');
const UI_HOOK = path.join(__dirname, 'ui-review-reminder.cjs');

function run(hook, stdin, env = {}) {
  const r = spawnSync(process.execPath, [hook], { input: stdin, encoding: 'utf8', env: { ...process.env, ...env } });
  return { status: r.status, stdout: r.stdout };
}

const bash = (command) => JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: process.cwd() });

function context(stdout) {
  const out = JSON.parse(stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  return out.hookSpecificOutput.additionalContext;
}

test('commit hook returns the Conventional Commits reminder as additionalContext', () => {
  const { status, stdout } = run(COMMIT_HOOK, bash('git commit -q -m "fix(api): x"'));
  assert.equal(status, 0);
  assert.match(context(stdout), /Conventional Commits/);
});

test('commit hook stays silent for other commands', () => {
  const { status, stdout } = run(COMMIT_HOOK, bash('git status'));
  assert.equal(status, 0);
  assert.equal(stdout, '');
});

test('UI hook reminds reviewers when a PR is opened with UI source changes', () => {
  const files = 'apps/web/src/features/orders/OrderScreenPage.tsx\ndocs/x.md';
  const { status, stdout } = run(UI_HOOK, bash('gh pr create --base main --title t --body-file b.md'), { UI_REVIEW_CHANGED_FILES: files });
  assert.equal(status, 0);
  const text = context(stdout);
  assert.match(text, /hci-reviewer/);
  assert.match(text, /turkish-ux-reviewer/);
});

test('UI hook stays silent when only tests or non-UI files changed', () => {
  const files = 'apps/web/src/features/orders/OrderScreenPage.test.tsx\napps/api/src/routes/orders.ts';
  const { status, stdout } = run(UI_HOOK, bash('gh pr create --title t'), { UI_REVIEW_CHANGED_FILES: files });
  assert.equal(status, 0);
  assert.equal(stdout, '');
});

test('UI hook stays silent for commands other than opening a PR', () => {
  const { status, stdout } = run(UI_HOOK, bash('git push'), { UI_REVIEW_CHANGED_FILES: 'apps/mobile/src/screens/OrderScreen.tsx' });
  assert.equal(status, 0);
  assert.equal(stdout, '');
});

for (const [name, hook] of [['commit', COMMIT_HOOK], ['UI', UI_HOOK]]) {
  test(`${name} hook exits 0 silently on malformed or null input`, () => {
    for (const input of ['not json', 'null', '']) {
      const { status, stdout } = run(hook, input, { UI_REVIEW_CHANGED_FILES: 'apps/web/src/a.tsx' });
      assert.equal(status, 0);
      assert.equal(stdout, '');
    }
  });
}
