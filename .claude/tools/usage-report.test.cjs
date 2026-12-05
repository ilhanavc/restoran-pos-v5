// Tests for usage-report.cjs (node:test, no dependencies).
// Run: node --test .claude/tools/usage-report.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { collect, aggregate, parseQuotaCsv, quotaDeltas } = require('./usage-report.cjs');

function assistant({ id, req, ts, branch = 'main', effort = 'medium', model = 'claude-opus-5-5', cr = 0, cw = 0, out = 0, input = 0 }) {
  return JSON.stringify({
    type: 'assistant', timestamp: ts, requestId: req, gitBranch: branch, effort,
    message: { id, model, usage: { input_tokens: input, cache_read_input_tokens: cr, cache_creation_input_tokens: cw, output_tokens: out } },
  });
}

function screenshotResult(ts) {
  return JSON.stringify({
    type: 'user', timestamp: ts,
    message: { content: [{ type: 'tool_result', content: [{ type: 'image', source: { data: 'x' } }] }] },
  });
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-report-'));
  const main = [
    assistant({ id: 'm1', req: 'r1', ts: '2026-12-01T10:00:00Z', cr: 100, cw: 10, out: 5 }),
    // streamed chunk of the same message: must be counted once
    assistant({ id: 'm1', req: 'r1', ts: '2026-12-01T10:00:01Z', cr: 100, cw: 10, out: 5 }),
    screenshotResult('2026-12-01T10:01:00Z'),
    assistant({ id: 'm2', req: 'r2', ts: '2026-12-01T10:02:00Z', branch: 'fix/a', effort: 'high', cr: 300, cw: 20, out: 7 }),
    'not json at all',
    assistant({ id: 'm3', req: 'r3', ts: '2026-12-01T11:00:00Z', branch: 'fix/a', cr: 50, out: 1 }),
  ];
  fs.writeFileSync(path.join(root, 's1.jsonl'), main.join('\n') + '\n');
  fs.mkdirSync(path.join(root, 's1', 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(root, 's1', 'subagents', 'agent-x.jsonl'),
    assistant({ id: 'a1', req: 'ra', ts: '2026-12-01T10:30:00Z', branch: 'fix/a', model: 'claude-sonnet-5-5', cr: 40, cw: 4, out: 2 }) + '\n');
  // second session overlapping s1 in time (for the "mixed" quota flag)
  fs.writeFileSync(path.join(root, 's2.jsonl'),
    assistant({ id: 'n1', req: 'q1', ts: '2026-12-01T10:45:00Z', cr: 10 }) + '\n');
  // third session, alone
  fs.writeFileSync(path.join(root, 's3.jsonl'),
    assistant({ id: 'p1', req: 'w1', ts: '2026-12-02T09:00:00Z', cr: 7 }) + '\n' +
    assistant({ id: 'p2', req: 'w2', ts: '2026-12-02T10:00:00Z', cr: 8 }) + '\n');
  return root;
}

test('counts streamed duplicates once and skips malformed lines', () => {
  const recs = collect({ root: fixture() });
  const s1Main = recs.filter((r) => r.sessionId === 's1' && !r.isSub);
  assert.equal(s1Main.length, 3);
  assert.equal(s1Main.reduce((a, r) => a + r.cacheRead, 0), 450);
});

test('separates subagent records and attributes them to the parent session', () => {
  const recs = collect({ root: fixture() });
  const sub = recs.filter((r) => r.isSub);
  assert.equal(sub.length, 1);
  assert.equal(sub[0].sessionId, 's1');
});

test('aggregates per session with max context, effort mix and screenshots', () => {
  const rows = aggregate(collect({ root: fixture() }), 'session');
  const s1 = rows.find((r) => r.key === 's1');
  assert.equal(s1.turns, 3);
  assert.equal(s1.maxContext, 320);
  assert.equal(s1.main.cacheRead, 450);
  assert.equal(s1.sub.cacheRead, 40);
  assert.deepEqual(s1.effort, { medium: 2, high: 1 });
  assert.equal(s1.screenshots, 1);
});

test('aggregates per branch across main and subagent records', () => {
  const rows = aggregate(collect({ root: fixture() }), 'branch');
  const fixA = rows.find((r) => r.key === 'fix/a');
  assert.equal(fixA.main.cacheRead, 350);
  assert.equal(fixA.sub.cacheRead, 40);
});

test('since filter drops older records', () => {
  const recs = collect({ root: fixture(), since: '2026-12-02' });
  assert.ok(recs.every((r) => r.sessionId === 's3'));
});

test('parses quota csv and computes deltas, flagging overlap and resets', () => {
  const csv = [
    'tarih_saat,olay,oturum_yuzde,haftalik_yuzde,not',
    '2026-12-01T09:55:00Z,acilis,10,40,',
    '2026-12-01T11:05:00Z,kapanis,35,44,bir, iki',
    '2026-12-02T08:58:00Z,acilis,80,50,',
    '2026-12-02T10:02:00Z,kapanis,5,52,',
  ].join('\n');
  const quota = parseQuotaCsv(csv);
  assert.equal(quota.length, 4);
  assert.equal(quota[1].note, 'bir, iki');
  const sessions = aggregate(collect({ root: fixture() }), 'session');
  const d = quotaDeltas(sessions, quota);
  assert.equal(d.s1.session, 25);
  assert.equal(d.s1.weekly, 4);
  assert.equal(d.s1.mixed, true);
  assert.equal(d.s3.weekly, 2);
  assert.equal(d.s3.sessionReset, true);
  assert.equal(d.s3.mixed, false);
});

// PR #892 review (codex)
const at = (iso) => Date.parse(iso);
const session = (key, startIso, endIso) => ({ key, start: at(startIso), end: at(endIso) });
const reading = (iso, sessionPct, weeklyPct = 50) => ({ ts: at(iso), event: '', session: sessionPct, weekly: weeklyPct, note: '' });

test('uses the readings nearest each session boundary, not a later session closing reading', () => {
  const a = session('A', '2026-12-01T10:00:00Z', '2026-12-01T11:00:00Z');
  const b = session('B', '2026-12-01T11:10:00Z', '2026-12-01T11:20:00Z');
  const quota = [reading('2026-12-01T09:59:00Z', 10), reading('2026-12-01T11:01:00Z', 20), reading('2026-12-01T11:21:00Z', 40)];
  const d = quotaDeltas([a, b], quota);
  assert.equal(d.A.session, 10);
  assert.equal(d.A.mixed, false);
});

test('flags as mixed when another session overlaps the reading interval', () => {
  const a = session('A', '2026-12-01T10:00:00Z', '2026-12-01T11:00:00Z');
  const b = session('B', '2026-12-01T11:05:00Z', '2026-12-01T11:20:00Z');
  // A's closing reading came late, after B had started
  const quota = [reading('2026-12-01T09:59:00Z', 10), reading('2026-12-01T11:10:00Z', 30)];
  const d = quotaDeltas([a, b], quota);
  assert.equal(d.A.mixed, true);
});

test('detects a 5-hour reset between consecutive readings even when the net delta is positive', () => {
  const a = session('A', '2026-12-01T10:00:00Z', '2026-12-01T16:00:00Z');
  const quota = [
    reading('2026-12-01T10:00:00Z', 10), reading('2026-12-01T12:00:00Z', 90),
    reading('2026-12-01T14:00:00Z', 0), reading('2026-12-01T16:00:00Z', 20),
  ];
  const d = quotaDeltas([a], quota);
  assert.equal(d.A.sessionReset, true);
});
