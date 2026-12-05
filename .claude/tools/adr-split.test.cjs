// Tests for adr-split.cjs (node:test, no dependencies).
// Run: node --test .claude/tools/adr-split.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parse, split, merge, checkIndex } = require('./adr-split.cjs');

const SOURCE = [
  '# Architectural Decision Records (ADR)',
  '',
  '## Şablon — her yeni ADR için kopyala',
  '',
  '```markdown',
  '## ADR-XXX: <kararın başlığı>',
  '## ADR-999: inside a fence, never a section',
  '```',
  '',
  '## Aktif kararlar',
  '',
  '## ADR-005: Claude Code otomasyon katmanı',
  '',
  '- **Durum**: Accepted',
  '- **Tarih**: 2026-04-25',
  '',
  '## ADR-001: Monorepo Yapısı | Paket İsimlendirme',
  '',
  '- **Durum**: Superseded by ADR-005',
  '- **Tarih**: 2026-04-22',
  '',
  '### ADR-001 alt başlık — stays inside',
  '',
  '```sql',
  '## ADR-002 this is SQL comment text inside a fence',
  '```',
  '',
  '## ADR-002 — Auth Stratejisi',
  '',
  '- **Durum**: Accepted',
  '',
  '## ADR-001 Amendment 1 — sonradan eklenen',
  '',
  'Amendment body.',
  '',
].join('\r\n');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'adr-split-'));
}

test('finds only level-2 ADR headings outside code fences', () => {
  const { sections } = parse(SOURCE);
  assert.deepEqual(sections.map((s) => s.num), ['005', '001', '002', '001']);
});

test('groups sections per number in original relative order', () => {
  const dir = tmp();
  const result = split(SOURCE, dir);
  const adr001 = fs.readFileSync(path.join(dir, result.files['001']), 'utf8');
  assert.ok(adr001.startsWith('## ADR-001: Monorepo'));
  assert.ok(adr001.indexOf('### ADR-001 alt başlık') < adr001.indexOf('## ADR-001 Amendment 1'));
  assert.ok(adr001.includes('## ADR-002 this is SQL comment text inside a fence'));
  assert.match(result.files['001'], /^ADR-001-monorepo-yapisi-paket-isimlendirme\.md$/);
});

test('round-trip reproduces the source byte-for-byte (after LF normalisation)', () => {
  const dir = tmp();
  split(SOURCE, dir);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, '_manifest.json'), 'utf8'));
  const rebuilt = merge(manifest, dir);
  assert.equal(rebuilt, SOURCE.replace(/\r\n/g, '\n'));
});

test('round-trip detects a changed byte', () => {
  const dir = tmp();
  const result = split(SOURCE, dir);
  const file = path.join(dir, result.files['002']);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('Auth', 'Auht'));
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, '_manifest.json'), 'utf8'));
  assert.notEqual(merge(manifest, dir), SOURCE.replace(/\r\n/g, '\n'));
});

test('index lists every number with title, status, date and link; pipes escaped', () => {
  const dir = tmp();
  const { index } = split(SOURCE, dir, { linkPrefix: 'docs/adr/' });
  assert.match(index, /\| ADR-001 \| Monorepo Yapısı \\\| Paket İsimlendirme \| Superseded by ADR-005 \| 2026-04-22 \| \[ADR-001-monorepo/);
  assert.match(index, /\| ADR-002 \| Auth Stratejisi \| Accepted \| — \|/);
  assert.ok(index.startsWith('# Architectural Decision Records (ADR)'));
});

test('checkIndex reports files missing from the index and dead index links', () => {
  const dir = tmp();
  const { index } = split(SOURCE, dir, { linkPrefix: '' });
  assert.deepEqual(checkIndex(index, dir, ''), { missingFromIndex: [], deadLinks: [] });
  fs.writeFileSync(path.join(dir, 'ADR-060-yeni.md'), '## ADR-060: yeni\n');
  const broken = index.replace(/\(ADR-002-[^)]+\)/, '(ADR-002-yok.md)');
  const result = checkIndex(broken, dir, '');
  assert.deepEqual(result.missingFromIndex, ['ADR-002-auth-stratejisi.md', 'ADR-060-yeni.md']);
  assert.deepEqual(result.deadLinks, ['ADR-002-yok.md']);
});
