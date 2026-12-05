#!/usr/bin/env node
// ADR-059: split the single-file ADR log into one file per ADR number, keep
// decisions.md as an index, and prove nothing was lost.
//
// A section starts at a level-2 heading `## ADR-NNN` outside code fences; `###`
// sub-headings and fenced text stay inside their section. All sections of one number are
// concatenated verbatim, in their original relative order. Line endings are normalised to
// LF (git stores this file with CRLF on some checkouts; EOL carries no content).
//
// Usage:
//   node .claude/tools/adr-split.cjs split --source <file> --out docs/adr \
//        --index .claude/memory/decisions.md --link-prefix ../../docs/adr/
//   node .claude/tools/adr-split.cjs verify --manifest docs/adr/_manifest.json --original <file>
//   node .claude/tools/adr-split.cjs check-index --index .claude/memory/decisions.md \
//        --dir docs/adr --link-prefix ../../docs/adr/

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SECTION_RE = /^## ADR-(\d{3})\b/;
const FENCE_RE = /^(```|~~~)/;
const PREAMBLE_FILE = '_preamble.md';
const MANIFEST_FILE = '_manifest.json';
const TR_MAP = { ç: 'c', ğ: 'g', ı: 'i', i̇: 'i', ö: 'o', ş: 's', ü: 'u', â: 'a', î: 'i', û: 'u' };

module.exports = { parse, split, merge, checkIndex };

if (require.main === module) cli(process.argv.slice(2));

function normalise(text) {
  return text.replace(/\r\n/g, '\n');
}

function parse(source) {
  const text = normalise(source);
  const sections = [];
  let inFence = false;
  let offset = 0;
  for (const line of text.split('\n')) {
    if (FENCE_RE.test(line)) inFence = !inFence;
    const m = !inFence && SECTION_RE.exec(line);
    if (m) sections.push({ num: m[1], start: offset, heading: line });
    offset += line.length + 1;
  }
  sections.forEach((s, i) => { s.end = i + 1 < sections.length ? sections[i + 1].start : text.length; });
  const preambleEnd = sections.length ? sections[0].start : text.length;
  return { text, preamble: text.slice(0, preambleEnd), sections };
}

// Writes per-ADR files, _preamble.md and _manifest.json into `outDir`; returns the index text.
function split(source, outDir, { linkPrefix = '' } = {}) {
  const { text, preamble, sections } = parse(source);
  fs.mkdirSync(outDir, { recursive: true });

  const byNum = new Map();
  for (const s of sections) {
    if (!byNum.has(s.num)) byNum.set(s.num, []);
    byNum.get(s.num).push(s);
  }

  const files = {};
  const contents = {};
  for (const [num, list] of byNum) {
    files[num] = `ADR-${num}-${slug(titleOf(list[0].heading, num))}.md`;
    contents[num] = '';
  }
  const manifestSections = [];
  for (const s of sections) {
    const body = text.slice(s.start, s.end);
    manifestSections.push({ num: s.num, file: files[s.num], offset: contents[s.num].length, length: body.length });
    contents[s.num] += body;
  }
  for (const num of byNum.keys()) fs.writeFileSync(path.join(outDir, files[num]), contents[num]);
  fs.writeFileSync(path.join(outDir, PREAMBLE_FILE), preamble);

  const manifest = {
    adr: 'ADR-059',
    sourceSha256: sha256(text),
    sourceLength: text.length,
    sectionCount: sections.length,
    numberCount: byNum.size,
    preamble: { file: PREAMBLE_FILE, length: preamble.length },
    sections: manifestSections,
  };
  fs.writeFileSync(path.join(outDir, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + '\n');

  return { files, manifest, index: buildIndex(preamble, byNum, files, linkPrefix, text) };
}

function merge(manifest, dir) {
  const cache = new Map();
  const read = (f) => {
    if (!cache.has(f)) cache.set(f, normalise(fs.readFileSync(path.join(dir, f), 'utf8')));
    return cache.get(f);
  };
  let out = read(manifest.preamble.file);
  for (const s of manifest.sections) out += read(s.file).slice(s.offset, s.offset + s.length);
  return out;
}

function checkIndex(index, dir, linkPrefix) {
  const escaped = linkPrefix.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const linkRe = new RegExp(`\\]\\(${escaped}(ADR-\\d{3}[^)]*\\.md)\\)`, 'g');
  const linked = new Set([...index.matchAll(linkRe)].map((m) => m[1]));
  const onDisk = fs.readdirSync(dir).filter((f) => /^ADR-\d{3}.*\.md$/.test(f));
  return {
    missingFromIndex: onDisk.filter((f) => !linked.has(f)).sort(),
    deadLinks: [...linked].filter((f) => !onDisk.includes(f)).sort(),
  };
}

// Index = original preamble (verbatim, with a notice under the title) + one table row per
// ADR number. Status and date come from the number's first section, as written there.
function buildIndex(preamble, byNum, files, linkPrefix, text) {
  const cell = (s) => s.replace(/\|/g, '\\|');
  const field = (body, name) => {
    const m = new RegExp(`^\\s*-\\s*\\*\\*${name}\\*\\*\\s*:\\s*(.+)$`, 'm').exec(body);
    return m ? m[1].trim() : '—';
  };
  const nums = [...byNum.keys()].sort();
  const rows = nums.map((num) => {
    const first = byNum.get(num)[0];
    const body = text.slice(first.start, first.end);
    const file = files[num];
    const parts = byNum.get(num).length;
    return `| ADR-${num} | ${cell(titleOf(first.heading, num))} | ${cell(field(body, 'Durum'))} | ${cell(field(body, 'Tarih'))} | [${file}](${linkPrefix}${file}) | ${parts} |`;
  });
  const max = Number(nums[nums.length - 1] ?? 0);
  const missing = [];
  for (let n = 1; n <= max; n += 1) {
    const num = String(n).padStart(3, '0');
    if (!byNum.has(num)) missing.push(`ADR-${num}`);
  }

  const [titleLine, ...rest] = preamble.split('\n');
  return [
    titleLine,
    '',
    '> **ADR-059 (2026-12-05):** ADR\'lerin metni artık `docs/adr/ADR-NNN-<kisa-ad>.md` dosyalarında — her numara tek dosya,',
    '> değişiklik notları (amendment) özgün sırasıyla aynı dosyada. Bu dosya **dizindir**: yeni ADR `docs/adr/`\'ye yazılır ve',
    '> aşağıdaki tabloya bir satır eklenir. Taşıma kanıtı: `docs/adr/_manifest.json` + `node .claude/tools/adr-split.cjs verify`.',
    ...rest,
    '| Numara | Başlık | Durum (ilk bölümde yazan) | Tarih | Dosya | Bölüm |',
    '|---|---|---|---|---|---|',
    ...rows,
    '',
    missing.length ? `Bölümü olmayan numaralar: ${missing.join(', ')}.` : '',
    '',
    '> "Durum" sütunu ADR\'nin **ilk** bölümünden okunur; sonraki amendment\'lar durumu değiştirmiş olabilir — kesin durum için dosyayı aç.',
    '',
  ].join('\n');
}

function titleOf(heading, num) {
  return heading.replace(new RegExp(`^## ADR-${num}\\b`), '').replace(/^[\s:—–-]+/, '').trim();
}

function slug(title) {
  const lower = title.toLocaleLowerCase('tr-TR');
  const ascii = [...lower].map((ch) => TR_MAP[ch] ?? ch).join('');
  return ascii.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50).replace(/-+$/, '') || 'adr';
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function cli(argv) {
  const [cmd] = argv;
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  if (cmd === 'split') {
    const source = fs.readFileSync(arg('--source'), 'utf8');
    const { manifest, index } = split(source, arg('--out'), { linkPrefix: arg('--link-prefix') ?? '' });
    fs.writeFileSync(arg('--index'), index);
    console.log(`split: ${manifest.sectionCount} bölüm, ${manifest.numberCount} ADR numarası → ${arg('--out')}`);
  } else if (cmd === 'verify') {
    const manifestPath = arg('--manifest');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const rebuilt = merge(manifest, path.dirname(manifestPath));
    const okHash = sha256(rebuilt) === manifest.sourceSha256;
    const original = arg('--original') ? normalise(fs.readFileSync(arg('--original'), 'utf8')) : null;
    const okOriginal = original === null || original === rebuilt;
    console.log(`verify: manifest özeti ${okHash ? 'EŞİT' : 'FARKLI'}` +
      (original === null ? '' : ` · özgün dosya ${okOriginal ? 'EŞİT' : 'FARKLI'}`) +
      ` · ${manifest.sectionCount} bölüm / ${manifest.numberCount} numara`);
    process.exit(okHash && okOriginal ? 0 : 1);
  } else if (cmd === 'check-index') {
    const result = checkIndex(fs.readFileSync(arg('--index'), 'utf8'), arg('--dir'), arg('--link-prefix') ?? '');
    console.log(`check-index: dizinde olmayan ${result.missingFromIndex.length}, ölü bağlantı ${result.deadLinks.length}`);
    for (const f of result.missingFromIndex) console.log(`  dizinde yok: ${f}`);
    for (const f of result.deadLinks) console.log(`  ölü bağlantı: ${f}`);
    process.exit(result.missingFromIndex.length || result.deadLinks.length ? 1 : 0);
  } else {
    console.error('kullanım: split | verify | check-index (dosya başındaki açıklamaya bakın)');
    process.exit(2);
  }
}
