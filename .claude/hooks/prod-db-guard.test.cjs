// Black-box tests for prod-db-guard.cjs (node:test, no dependencies).
// Run: node --test .claude/hooks/
// The hook is fed fake tool-call JSON on stdin; no command is ever executed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const HOOK = path.join(__dirname, 'prod-db-guard.cjs');
const PROD = 'ssh -i ~/.ssh/restoran_pos_ed25519 root@167.233.78.127';
// ADR-060: the restricted user; reads through it need no question from this hook.
const OPS = 'ssh -i ~/.ssh/restoran_pos_ops ops@167.233.78.127';

function run(stdin) {
  const result = spawnSync(process.execPath, [HOOK], { input: stdin, encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout };
}

function decisionFor(command, toolName = 'Bash') {
  const { status, stdout } = run(JSON.stringify({ tool_name: toolName, tool_input: { command } }));
  assert.equal(status, 0, 'hook must always exit 0');
  if (!stdout) return 'pass';
  return JSON.parse(stdout).hookSpecificOutput.permissionDecision;
}

const MUST_ASK = {
  // Already caught before SEC-11
  'DELETE FROM on prod': `${PROD} "psql pos_prod -c \\"DELETE FROM orders\\""`,
  'lowercase delete from': `${PROD} "psql pos_prod -c \\"delete from orders\\""`,
  'UPDATE without WHERE': `${PROD} "psql pos_prod -c \\"UPDATE orders SET total=0\\""`,
  'TRUNCATE': `${PROD} "psql pos_prod -c \\"TRUNCATE orders\\""`,
  // Escaped the old hook (audit 2026-12-04)
  'DROP SCHEMA': `${PROD} "psql pos_prod -c \\"DROP SCHEMA public CASCADE\\""`,
  'ALTER TABLE DROP COLUMN': `${PROD} "psql pos_prod -c \\"ALTER TABLE orders DROP COLUMN total\\""`,
  'psql -f (hidden SQL)': `${PROD} "psql pos_prod -f /root/x.sql"`,
  'psql --file (hidden SQL)': `${PROD} "sudo -u postgres psql -d pos_prod --file=/root/x.sql"`,
  'node-pg-migrate down': `${PROD} "cd /opt/restoran-pos && npx node-pg-migrate down"`,
  'migrate:down script': `${PROD} "cd /opt/restoran-pos && pnpm --filter @restoran-pos/db migrate:down"`,
  'dropdb': `${PROD} dropdb pos_prod`,
  'pg_restore --clean': `${PROD} pg_restore --clean -d pos_prod x.dump`,
  'pg_restore -c': `${PROD} pg_restore -c -d pos_prod x.dump`,
  'rm -rf on server': `${PROD} rm -rf /opt/restoran-pos`,
  'hostname instead of IP + DELETE': `ssh root@restoranpos.org "psql -c \\"DELETE FROM orders\\""`,
  'UPDATE WHERE true': `${PROD} "psql pos_prod -c \\"UPDATE orders SET total=0 WHERE true\\""`,
  'UPDATE WHERE 1=1': `${PROD} "psql pos_prod -c \\"UPDATE orders SET total=0 WHERE 1 = 1\\""`,
  // New destructive patterns
  'DROP ROLE': `${PROD} "psql pos_prod -c \\"DROP ROLE app_tenant\\""`,
  'DROP POLICY': `${PROD} "psql pos_prod -c \\"DROP POLICY tenant_isolation ON orders\\""`,
  'DROP FUNCTION': `${PROD} "psql pos_prod -c \\"DROP FUNCTION lock_subscription\\""`,
  'DROP INDEX': `${PROD} "psql pos_prod -c \\"DROP INDEX orders_tenant_idx\\""`,
  'DROP OWNED': `${PROD} "psql pos_prod -c \\"DROP OWNED BY app_tenant\\""`,
  'disable RLS': `${PROD} "psql pos_prod -c \\"ALTER TABLE orders DISABLE ROW LEVEL SECURITY\\""`,
  'no force RLS': `${PROD} "psql pos_prod -c \\"ALTER TABLE orders NO FORCE ROW LEVEL SECURITY\\""`,
  'ALTER ROLE': `${PROD} "psql pos_prod -c \\"ALTER ROLE app_tenant BYPASSRLS\\""`,
  'REVOKE': `${PROD} "psql pos_prod -c \\"REVOKE SELECT ON orders FROM app_tenant\\""`,
  'GRANT': `${PROD} "psql pos_prod -c \\"GRANT ALL ON orders TO public\\""`,
  'dropuser': `${PROD} dropuser migrator`,
  'pm2 delete': `${PROD} pm2 delete pos-api`,
  'pm2 stop': `${PROD} pm2 stop pos-api`,
  'systemctl stop': `${PROD} systemctl stop postgresql`,
  'reboot': `${PROD} reboot`,
  'ufw disable': `${PROD} ufw disable`,
  'pos-release deploy': `${PROD} pos-release deploy main`,
  'pos-release rollback': `${PROD} pos-release rollback`,
  'secrets file path marker': `cat /root/pos-secrets.env; psql -c "DELETE FROM orders"`,
  // security-reviewer findings (2026-12-05)
  'psql reading stdin redirect': `${PROD} "psql pos_prod < /root/x.sql"`,
  'pipe into psql': `cat x.sql | ${PROD} "sudo -u postgres psql pos_prod"`,
  'psql \\i include': `${PROD} "psql pos_prod -c '\\i /root/x.sql'"`,
  'psql combined -1f flag': `${PROD} "psql pos_prod -1f /root/x.sql"`,
  'UPDATE with alias, no WHERE': `${PROD} "psql pos_prod -c \\"UPDATE orders o SET total=0\\""`,
  'UPDATE ONLY, no WHERE': `${PROD} "psql pos_prod -c \\"UPDATE ONLY orders SET total=0\\""`,
  'WHERE-less UPDATE next to a WHERE query': `${PROD} "psql pos_prod -c \\"UPDATE orders SET total=0; SELECT 1 FROM orders WHERE id=1\\""`,
  'comment-split DELETE': `${PROD} "psql pos_prod -c \\"DELETE/**/FROM orders\\""`,
  'heredoc DELETE': `${PROD} 'bash -s' <<'EOF'\nsudo -u postgres psql pos_prod -c "DELETE\nFROM orders"\nEOF`,
  'pm2 restart': `${PROD} pm2 restart pos-api`,
  'pm2 reload': `${PROD} pm2 reload pos-api`,
  'systemctl restart': `${PROD} systemctl restart nginx`,
  'pkill': `${PROD} pkill node`,
  'rm -f -r': `${PROD} rm -f -r /opt/restoran-pos/apps`,
  'rm --recursive': `${PROD} rm --recursive /var/backups`,
  'sudo reboot': `${PROD} sudo reboot`,
  // PR #891 review (codex) — regressions vs the old hook
  'UPDATE with shell-escaped quoted table': `${PROD} 'psql pos_prod -c "UPDATE \\"orders\\" SET total=0"'`,
  'comment delimiters inside string literals': `${PROD} "psql pos_prod -c \\"SELECT '/*'; DELETE FROM orders; SELECT '*/';\\""`,
};

const BREAK_GLASS = {
  'root login that only reads': `${PROD} pm2 ls`,
  'root with -l': 'ssh -l root 167.233.78.127 uptime',
  'plain push to prod': 'git push prod main',
  'push to prod followed by a semicolon': 'git push prod; echo ok',
  'push to prod from another folder': 'git -C /d/restoran-pos-v5 push prod main',
  'root by host name': 'ssh root@restoranpos.org uptime',
  'superuser psql': `${OPS} "sudo -u postgres psql -d pos_prod -Atc 'SELECT 1'"`,
  'superuser psql with -n': `${OPS} "sudo -n -u postgres psql -d pos_prod -Atc 'SELECT 1'"`,
  'psql -U postgres': `${OPS} "psql -U postgres -d pos_prod -Atc 'SELECT 1'"`,
  'secrets file': `${OPS} cat /etc/restoran-pos/api.env`,
  'code push to prod': 'GIT_SSH_COMMAND="ssh -i ~/.ssh/restoran_pos_ed25519" git push prod main',
};

const MUST_PASS = {
  'prod read-only SELECT': `${OPS} "psql -U ops_readonly -d pos_prod -Atc \\"SELECT count(*) FROM orders\\""`,
  'prod UPDATE with real WHERE (still allowed by guard)': `${OPS} "psql pos_prod -c \\"UPDATE orders SET note='x' WHERE id='abc'\\""`,
  'prod pm2 ls': `${OPS} pm2 ls`,
  'prod pm2 logs': `${OPS} "pm2 logs pos-api --lines 50 --nostream"`,
  'prod health curl': 'curl -s https://restoranpos.org/api/health',
  'local dev DELETE': 'psql -d pos_dev -c "DELETE FROM orders"',
  'local rm -rf node_modules': 'rm -rf node_modules',
  'local migrate down on dev': 'pnpm --filter @restoran-pos/db migrate:down',
  'prod SELECT with < comparison': `${OPS} "psql pos_prod -c \\"SELECT count(*) FROM orders WHERE total_kurus < 1000\\""`,
  'prod psql output piped to head': `${OPS} "psql pos_prod -Atc \\"SELECT 1\\" | head -5"`,
  'prod last reboot (read-only)':`${OPS} last reboot`,
  'prod grep log for shutdown': `${OPS} "pm2 logs pos-api --nostream | grep shutdown"`,
  'prod UPDATE alias with WHERE': `${OPS} "psql pos_prod -c \\"UPDATE orders o SET note='x' WHERE o.id='abc'\\""`,
  'prod SELECT mentioning deleted_at':`${OPS} "psql pos_prod -c \\"SELECT count(*) FROM products WHERE deleted_at IS NULL\\""`,
  'ops wrapper: release status': `${OPS} sudo -n pos-ops-read release-status`,
  'ops wrapper: api log': `${OPS} sudo -n pos-ops-read api-log out 100`,
  'git push of a branch named after prod': 'git push origin fix/prod-guard',
  'git push to GitHub': 'git push origin fix/restoranpos.org-link',
};

for (const [name, command] of Object.entries(MUST_ASK)) {
  test(`asks: ${name}`, () => {
    assert.equal(decisionFor(command), 'ask');
  });
}

for (const [name, command] of Object.entries(BREAK_GLASS)) {
  test(`asks as break-glass: ${name}`, () => {
    const { stdout } = run(JSON.stringify({ tool_name: 'Bash', tool_input: { command } }));
    assert.match(JSON.parse(stdout).hookSpecificOutput.permissionDecisionReason, /^Kırık cam/);
  });
}

for (const [name, command] of Object.entries(MUST_PASS)) {
  test(`passes: ${name}`, () => {
    assert.equal(decisionFor(command), 'pass');
  });
}

test('passes silently on malformed JSON', () => {
  const { status, stdout } = run('not json');
  assert.equal(status, 0);
  assert.equal(stdout, '');
});

test('passes silently on JSON null (must not crash: onFailure=block would stop all Bash)', () => {
  const { status, stdout } = run('null');
  assert.equal(status, 0);
  assert.equal(stdout, '');
});

test('passes silently on non-string command', () => {
  const { status } = run(JSON.stringify({ tool_name: 'Bash', tool_input: { command: { x: 1 } } }));
  assert.equal(status, 0);
});

test('ignores non-Bash tools', () => {
  assert.equal(decisionFor(`${PROD} psql pos_prod -c "DROP SCHEMA public"`, 'Read'), 'pass');
});

test('passes on empty command', () => {
  assert.equal(decisionFor(''), 'pass');
});
