#!/usr/bin/env node
// PreToolUse(Bash) reminder before `git commit`: Conventional Commits format.
// Plain stdout from a PreToolUse hook never reaches the model, so the reminder is sent as
// JSON additionalContext. Reminder only: every path ends in exit 0.

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('error', () => process.exit(0));
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  try {
    const input = JSON.parse(raw || 'null');
    const command = input && typeof input === 'object' ? input.tool_input?.command : undefined;
    if (input?.tool_name === 'Bash' && typeof command === 'string' && /\bgit\s+commit\b/.test(command)) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          additionalContext:
            'Hatırlatma (git-workflow.md): commit mesajı Conventional Commits biçiminde olmalı — ' +
            '`type(scope): özet` (feat, fix, refactor, chore, docs, test, build, ci, perf, style). ' +
            'İlk commit\'ten önce dal açılmış olmalı (main\'e doğrudan commit yok).',
        },
      }));
    }
  } catch {
    // reminder only — never block a commit
  }
  process.exit(0);
});
