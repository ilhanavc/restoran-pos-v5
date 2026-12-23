#!/usr/bin/env node
// PreToolUse(Bash) guard: destructive commands aimed at prod ask for confirmation.
// CLAUDE.md "Asla yapmayacaklarımız": kullanıcı verisini prod DB'de test amaçlı silmek.
// Prod Postgres yalnız localhost dinler (docs/ops/deploy.md §2) — buraya ulaşan tek yol
// SSH veya prod sunucu üzerinde çalışan komut; her ikisi de aşağıdaki işaretlerden
// birini taşır.
//
// Pattern-based, so this is a SECOND layer. Known blind spots: an ssh config alias or a
// $HOST variable (no marker in the text — covered by the `ask` rule on ssh/scp/sftp/rsync
// in settings.local.json) and a local script that connects to prod internally (no prod
// credentials exist on the dev machine). Primary controls: that ssh `ask` rule and
// server-side roles. Registered with onFailure:"block", so this script must never crash:
// every path ends in exit 0. Tests: prod-db-guard.test.cjs (run in CI).

const MAX_COMMAND_LENGTH = 200_000;

const PROD_MARKERS = [
  '167.233.78.127',
  'restoranpos.org',
  'pos_prod',
  'restoran_pos_ed25519',
  '/etc/restoran-pos',
  '/opt/restoran-pos',
  'pos-secrets.env',
  'restoran_pos_ops',
];

// [label, pattern] — label is shown to the user in the confirmation reason.
const DESTRUCTIVE_PATTERNS = [
  ['DROP', /\bDROP\s+(TABLE|DATABASE|SCHEMA|ROLE|USER|INDEX|VIEW|MATERIALIZED\s+VIEW|FUNCTION|PROCEDURE|POLICY|TRIGGER|TYPE|EXTENSION|OWNED|SEQUENCE)\b/i],
  ['TRUNCATE', /\bTRUNCATE\b/i],
  ['DELETE FROM', /\bDELETE\s+FROM\b/i],
  ['ALTER TABLE … DROP', /\bALTER\s+TABLE\b[^;]*\bDROP\b/i],
  ['RLS kapatma', /\b(DISABLE|NO\s+FORCE)\s+ROW\s+LEVEL\s+SECURITY\b/i],
  ['ALTER ROLE/USER', /\bALTER\s+(ROLE|USER)\b/i],
  ['REVOKE', /\bREVOKE\b/i],
  ['GRANT', /\bGRANT\b[^;]*\bTO\b/i],
  ['UPDATE … WHERE true', /\bUPDATE\b[^;]*\bSET\b[^;]*\bWHERE\s+(TRUE|1\s*=\s*1)\b/i],
  // SQL the guard cannot see: from a file, a redirect, a pipe or a psql include.
  ['psql -f (dosyadan SQL)', /\bpsql\b[^;|&]*\s(-[a-zA-Z0-9]*f(\s|=)|--file\b)/],
  ['psql < dosya', /\bpsql\b[^;|&]*\s<\s*[~./\w-]*\.(sql|dump|txt)\b/],
  ['psql\'e boru', /\|[^;&]*\bpsql\b/],
  ['psql \\i', /\\i[r]?\s/],
  ['migration geri alma', /\bmigrate(\s+|:)down\b/i],
  ['dropdb/dropuser', /\b(dropdb|dropuser)\b/],
  ['pg_restore --clean', /\bpg_restore\b[^;|&]*\s(--clean|-c)\b/],
  ['rm -r', /\brm\b[^;|&]*(\s-[a-zA-Z]*r[a-zA-Z]*\b|\s--recursive\b)/],
  ['pm2 delete/kill/stop/restart', /\bpm2\s+(delete|kill|stop|restart|reload)\b/],
  ['systemctl stop/restart/disable', /\bsystemctl\s+(stop|restart|disable|mask)\b/],
  ['süreç öldürme', /\b(pkill|killall)\b|\bkill\s+-/],
  // Command position only, so `last reboot` or `grep shutdown` do not trigger.
  ['reboot/shutdown', /(^|[;&|(\n]\s*|["']\s*|\bsudo\s+|@[\w.-]+\s+)(reboot|shutdown)\b/],
  ['ufw disable', /\bufw\s+disable\b/],
  ['pos-release deploy/rollback', /\bpos-release\s+(deploy|rollback)\b/],
];

const PUSH_TO_PROD = /\bgit\b[^;|&\n]*\spush\b[^;|&\n]*\sprod(?![\w/-])/;

// ADR-060 K4.2 — the break-glass paths. Reading works through `ops@` + `pos-ops-read` /
// `ops_readonly`; anything below reaches production with unlimited rights, so it always asks,
// even when the command itself only reads.
const BREAK_GLASS_PATTERNS = [
  ['root girişi', /\broot@|\bssh\b[^;|&]*\s-l\s*root\b/],
  ['postgres süper kullanıcısı', /\bsudo\s+(-\S+\s+)*-?u\s*postgres\b|\bsu\s+(-\s+)?postgres\b|\bpsql\b[^;|&]*\s-U\s*postgres\b/],
  ['sır dosyası', /pos-secrets\.env|\/etc\/restoran-pos\/\S*\.env/],
  ['canlıya kod gönderme', PUSH_TO_PROD],
];

// \S+ keeps shell-escaped identifiers such as \"orders\" matching.
const UNBOUNDED_UPDATE = /\bUPDATE\s+(ONLY\s+)?\S+(\s+(AS\s+)?\w+)?\s+SET\b/i;

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('error', () => process.exit(0));
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  try {
    const out = evaluate(raw);
    if (out) process.stdout.write(JSON.stringify(out));
  } catch {
    // Fail open on our own bugs: a crash here would block every Bash call (onFailure=block).
  }
  process.exit(0);
});

function evaluate(text) {
  let input;
  try {
    input = JSON.parse(text || '{}');
  } catch {
    return null;
  }
  if (!input || typeof input !== 'object' || input.tool_name !== 'Bash') return null;
  const rawCommand = input.tool_input?.command;
  if (typeof rawCommand !== 'string' || !rawCommand) return null;

  const original = rawCommand.slice(0, MAX_COMMAND_LENGTH);
  // `git push prod` names a git remote, not the server → no marker in the text.
  if (!PROD_MARKERS.some((m) => original.includes(m)) && !PUSH_TO_PROD.test(original)) return null;
  // Match against the original AND a copy with SQL block comments stripped: stripping catches
  // `DELETE/**/FROM`, but `/*` inside a string literal would erase real statements, so the
  // original must be checked too.
  const variants = [original, original.replace(/\/\*[\s\S]*?\*\//g, ' ')];

  const hits = DESTRUCTIVE_PATTERNS
    .filter(([, p]) => variants.some((v) => p.test(v)))
    .map(([label]) => label);
  // UPDATE without a WHERE clause is a full-table write. Checked per statement so a WHERE in
  // a neighbouring query does not hide it.
  const hasUnboundedUpdate = variants.some((v) =>
    v.split(';').some((s) => UNBOUNDED_UPDATE.test(s) && !/\bWHERE\b/i.test(s)));
  if (hasUnboundedUpdate) hits.push('WHEREsiz UPDATE');
  const breakGlass = BREAK_GLASS_PATTERNS.filter(([, p]) => p.test(original)).map(([label]) => label);
  if (hits.length === 0 && breakGlass.length === 0) return null;
  if (hits.length === 0) {
    return ask(
      `Kırık cam: bu komut canlıya sınırsız yetkiyle bağlanıyor (${breakGlass.join(', ')}). ` +
        'Yalnız okuma gerekiyorsa `ops` kullanıcısı yeterli (deploy.md §18, ADR-060). Yayın ya da bakım ise onaylayın.',
    );
  }

  return ask(
    `Bu komut canlı sisteme yıkıcı bir işlem gönderiyor gibi görünüyor (${hits.join(', ')}). ` +
      'CLAUDE.md: "Asla kullanıcı verisini prod DB\'de test amaçlı silmek". Devam etmeden önce kullanıcıya onaylat.',
  );
}

function ask(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: reason,
    },
  };
}
