#!/usr/bin/env node
// Claude Code usage report for this project, from local session transcripts.
//
// Reads only numeric usage fields plus gitBranch / effort / model / timestamp — never
// message content — and prints per-session or per-branch totals. Optionally joins a
// hand-kept quota log (the desktop app does not run statusLine, so the plan-usage
// percentages can only be read from its usage ring). Token totals are NOT quota: how
// cached tokens weigh against subscription limits is not documented.
// See docs/engineering/claude-usage-measurement.md.
//
// Usage:
//   node .claude/tools/usage-report.cjs [--by session|branch] [--since YYYY-MM-DD]
//                                       [--quota <csv>] [--json] [--root <dir>]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_ROOT = path.join(os.homedir(), '.claude', 'projects', 'D--restoran-pos-v5');
const DEFAULT_QUOTA = path.join(os.homedir(), '.claude', 'usage-log', 'kota.csv');
const QUOTA_HEADER = 'tarih_saat,olay,oturum_yuzde,haftalik_yuzde,not';
const QUOTA_BEFORE_MS = 15 * 60 * 1000;
const QUOTA_AFTER_MS = 30 * 60 * 1000;

module.exports = { collect, aggregate, parseQuotaCsv, quotaDeltas };

if (require.main === module) main(process.argv.slice(2));

// Returns usage records (one per assistant message, de-duplicated across streamed chunks
// and files). Screenshot events are attached as `records.screenshots`.
function collect({ root = DEFAULT_ROOT, since } = {}) {
  const sinceMs = since ? Date.parse(since) : -Infinity;
  const seen = new Set();
  const records = [];
  const screenshots = [];
  for (const file of listJsonl(root)) {
    const rel = path.relative(root, file).split(path.sep);
    const isSub = rel.includes('subagents');
    const sessionId = isSub ? rel[0] : path.basename(file, '.jsonl');
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const ts = Date.parse(entry.timestamp ?? '');
      if (Number.isNaN(ts) || ts < sinceMs) continue;
      if (entry.type === 'user' && !isSub && hasImageResult(entry)) {
        screenshots.push({ sessionId, ts, branch: entry.gitBranch ?? '?' });
        continue;
      }
      const usage = entry.message?.usage;
      if (entry.type !== 'assistant' || !usage) continue;
      const key = `${entry.message.id}|${entry.requestId ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      records.push({
        sessionId, isSub, ts,
        branch: entry.gitBranch ?? '?',
        effort: entry.effort ?? 'none',
        model: entry.message.model ?? '?',
        input: usage.input_tokens ?? 0,
        cacheRead: usage.cache_read_input_tokens ?? 0,
        cacheWrite: usage.cache_creation_input_tokens ?? 0,
        output: usage.output_tokens ?? 0,
      });
    }
  }
  records.screenshots = screenshots;
  return records;
}

// by: 'session' | 'branch'. Main-session and subagent tokens are kept apart.
function aggregate(records, by = 'session') {
  const groups = new Map();
  const get = (key) => {
    if (!groups.has(key)) {
      groups.set(key, {
        key, start: Infinity, end: -Infinity, turns: 0, maxContext: 0,
        main: tokens(), sub: tokens(), effort: {}, models: {}, screenshots: 0,
      });
    }
    return groups.get(key);
  };
  for (const r of records) {
    const g = get(by === 'branch' ? r.branch : r.sessionId);
    const bucket = r.isSub ? g.sub : g.main;
    bucket.input += r.input;
    bucket.cacheRead += r.cacheRead;
    bucket.cacheWrite += r.cacheWrite;
    bucket.output += r.output;
    if (r.isSub) continue;
    g.turns += 1;
    g.start = Math.min(g.start, r.ts);
    g.end = Math.max(g.end, r.ts);
    g.maxContext = Math.max(g.maxContext, r.input + r.cacheRead + r.cacheWrite);
    g.effort[r.effort] = (g.effort[r.effort] ?? 0) + 1;
    g.models[r.model] = (g.models[r.model] ?? 0) + 1;
  }
  for (const s of records.screenshots ?? []) {
    const key = by === 'branch' ? s.branch : s.sessionId;
    if (groups.has(key)) groups.get(key).screenshots += 1;
  }
  return [...groups.values()].sort((a, b) => a.start - b.start);
}

function parseQuotaCsv(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/).slice(1)) {
    if (!line.trim()) continue;
    const [when, event, sessionPct, weeklyPct, ...note] = line.split(',');
    const ts = Date.parse(when);
    if (Number.isNaN(ts)) continue;
    rows.push({ ts, event, session: Number(sessionPct), weekly: Number(weeklyPct), note: note.join(',').trim() });
  }
  return rows.sort((a, b) => a.ts - b.ts);
}

// Quota change across each session. The opening reading is the one nearest the session
// start (at most 15 min before or during it), the closing reading the one nearest its end
// (at most 30 min after or during it). `mixed` = another session overlapped the interval
// between those two readings, so the change is not this session's alone. `sessionReset` =
// the 5-hour window dropped between any two consecutive readings in that interval.
function quotaDeltas(sessions, quota) {
  const out = {};
  for (const s of sessions) {
    if (!Number.isFinite(s.start)) continue;
    const candidates = quota.filter((q) => q.ts >= s.start - QUOTA_BEFORE_MS && q.ts <= s.end + QUOTA_AFTER_MS);
    if (candidates.length < 2) continue;
    const nearest = (t) => candidates.reduce((best, q) => (Math.abs(q.ts - t) < Math.abs(best.ts - t) ? q : best));
    const first = nearest(s.start);
    const last = nearest(s.end);
    if (last.ts <= first.ts) continue;
    const span = candidates.filter((q) => q.ts >= first.ts && q.ts <= last.ts);
    const from = Math.min(first.ts, s.start);
    const to = Math.max(last.ts, s.end);
    out[s.key] = {
      session: last.session - first.session,
      weekly: last.weekly - first.weekly,
      sessionReset: span.some((q, i) => i > 0 && q.session < span[i - 1].session),
      mixed: sessions.some((o) => o !== s && o.start <= to && o.end >= from),
    };
  }
  return out;
}

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const by = arg('--by') ?? 'session';
  const records = collect({ root: arg('--root') ?? DEFAULT_ROOT, since: arg('--since') });
  const rows = aggregate(records, by);

  const quotaPath = arg('--quota') ?? DEFAULT_QUOTA;
  if (!fs.existsSync(quotaPath) && !arg('--quota')) {
    fs.mkdirSync(path.dirname(quotaPath), { recursive: true });
    fs.writeFileSync(quotaPath, QUOTA_HEADER + '\n');
  }
  const deltas = by === 'session' && fs.existsSync(quotaPath)
    ? quotaDeltas(rows, parseQuotaCsv(fs.readFileSync(quotaPath, 'utf8')))
    : {};

  if (argv.includes('--json')) {
    process.stdout.write(JSON.stringify(rows.map((r) => ({ ...r, quota: deltas[r.key] ?? null })), null, 2) + '\n');
    return;
  }
  const M = (n) => (n / 1e6).toFixed(1);
  const header = ['başlangıç', by === 'branch' ? 'dal' : 'oturum', 'adım', 'enBüyükBağlam', 'anaOku(M)', 'anaYaz(M)', 'anaÇıktı(M)', 'altAjanOku(M)', 'ekranGör', 'effort', 'kota5s', 'kotaHafta'];
  const lines = rows.map((r) => {
    const q = deltas[r.key];
    const flag = q ? (q.mixed ? '*' : '') + (q.sessionReset ? '↺' : '') : '';
    return [
      Number.isFinite(r.start) ? new Date(r.start).toISOString().slice(0, 16).replace('T', ' ') : '-',
      by === 'branch' ? r.key : r.key.slice(0, 8),
      r.turns, r.maxContext, M(r.main.cacheRead), M(r.main.cacheWrite), M(r.main.output), M(r.sub.cacheRead),
      r.screenshots,
      Object.entries(r.effort).map(([k, v]) => `${k}:${v}`).join(' '),
      q ? `${q.session}${flag}` : '', q ? `${q.weekly}` : '',
    ];
  });
  const table = [header, ...lines];
  const widths = header.map((_, i) => Math.max(...table.map((row) => String(row[i]).length)));
  for (const row of table) console.log(row.map((c, i) => String(c).padEnd(widths[i])).join('  '));
  const total = rows.reduce((a, r) => ({ main: a.main + r.main.cacheRead, sub: a.sub + r.sub.cacheRead }), { main: 0, sub: 0 });
  console.log(`\ntoplam önbellek okuma — ana: ${M(total.main)} M · alt-ajan: ${M(total.sub)} M` +
    '\n* = aynı aralıkta başka oturum vardı (kota farkı yalnız bu oturumun değil) · ↺ = 5 saatlik pencere sıfırlandı' +
    '\nToken ≠ kota: önbellekten okunan token\'ın kotaya ağırlığı belgelenmemiş.');
}

function tokens() {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
}

function hasImageResult(entry) {
  const content = entry.message?.content;
  if (!Array.isArray(content)) return false;
  return content.some((c) => c?.type === 'tool_result' && Array.isArray(c.content) && c.content.some((x) => x?.type === 'image'));
}

function listJsonl(dir) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listJsonl(p));
    else if (e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}
