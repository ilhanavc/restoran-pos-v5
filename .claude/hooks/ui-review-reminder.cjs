#!/usr/bin/env node
// PreToolUse(Bash) reminder when a PR is opened (`gh pr create`) with web/mobile UI source
// changes: the UI review gate (hci-reviewer + i18n-key-checker + turkish-ux-reviewer).
// It used to be a Stop hook printing plain text, which never reached the model. Now it is
// JSON additionalContext at PR time. Reminder only: every path ends in exit 0.
// UI_REVIEW_CHANGED_FILES (newline-separated) overrides git, for tests.

const { execSync } = require('node:child_process');

const UI_FILE = /^apps\/(web|mobile)\/src\/.*\.(tsx|ts)$/;

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('error', () => process.exit(0));
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  try {
    const input = JSON.parse(raw || 'null');
    const command = input && typeof input === 'object' ? input.tool_input?.command : undefined;
    if (input?.tool_name === 'Bash' && typeof command === 'string' && /\bgh\s+pr\s+create\b/.test(command)) {
      const touchesUi = changedFiles(input.cwd).some((f) => UI_FILE.test(f) && !/\.(test|spec)\./.test(f));
      if (touchesUi) {
        process.stdout.write(JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            additionalContext:
              'Hatırlatma (CLAUDE.md "Nasıl çalışırız" + .claude/rules/ui.md): bu PR apps/web veya apps/mobile UI ' +
              'kodu değiştiriyor. PR açmadan önce hci-reviewer + i18n-key-checker + turkish-ux-reviewer ' +
              'incelemeleri alındı mı? Alınmadıysa önce onları çalıştır.',
          },
        }));
      }
    }
  } catch {
    // reminder only — never block
  }
  process.exit(0);
});

function changedFiles(cwd) {
  if (process.env.UI_REVIEW_CHANGED_FILES !== undefined) {
    return process.env.UI_REVIEW_CHANGED_FILES.split('\n').map((f) => f.trim()).filter(Boolean);
  }
  const run = (cmd) => {
    try {
      return execSync(cmd, { cwd: cwd || process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return '';
    }
  };
  const branch = run('git diff --name-only origin/main...HEAD');
  const working = run('git status --porcelain').split('\n').map((l) => l.slice(3));
  return [...branch.split('\n'), ...working].map((f) => f.trim().replace(/\\/g, '/')).filter(Boolean);
}
