## ADR-005: Claude Code otomasyon katmanı (MCP + skill + agent + hook)

- **Durum**: Accepted
- **Tarih**: 2026-04-25

### Bağlam
v5 monorepo'sunda 7 reviewer subagent + 8 skill var ama (a) Postgres şema introspection elle `docker exec`, (b) ADR'ı kapatma akışı yok, (c) kapsam kilidi & i18n key denetimi her PR'da elle yapılıyor, (d) tip drift ve migration gate'i otomatik hatırlatılmıyor.

### Karar
Aşağıdaki katmanı **CLAUDE.md anayasası altına** ekliyoruz:
- **MCP**: `postgres` (lokal `pos_dev` introspection) + `context7` (Express 5 / Kysely / zod canlı doc).
- **Skill**: `adr-closer` (Accepted'e taşı + cross-link), `scope-guard` (MVP-vs-v5.1 kontrol).
- **Subagent**: `kapsam-kilidi-reviewer` (PR diff → MVP whitelist), `i18n-key-checker` (hardcoded TR string + duplike key tarayıcı).
- **Hook**: `PostToolUse(Edit|Write)` → değişen paketin `tsc --noEmit`'ı; `PreToolUse(Edit|Write on packages/db/migrations/**)` → `db-migration-guard` hatırlatması.

### Alternatifler
- **A**: Hiçbir şey ekleme — Eksisi: anayasa kuralları manuel uygulanmaya devam eder, sessiz kapsam büyümesi riski.
- **B**: Sadece subagent ekle, MCP'siz — Eksisi: Postgres şema soruları her seferinde Bash'te kalır, context şişer.

### Sonuçlar
- (+) ADR-first / kapsam kilidi / i18n / typecheck disiplinini araç katmanına devrederiz.
- (+) Postgres + canlı doc MCP'si ile main context'te kod yazmak için yer kalır (Core Directive #5).
- (−) settings.json + .claude/ altında ekstra dosya yükü; kurulum tek seferlik.
- (−) MCP serverları için `claude mcp add` lokal kullanıcıda çalıştırılır (repo'ya commit edilmez).

### Referanslar
- CLAUDE.md → Core directives 1–7
- docs/project-charter.md → MVP / v5.1 ayrımı

### Amendment 1 (2026-12-05) — kanca envanteri gerçeğe göre

Karar metnindeki kancalar zamanla değişti; ADR-005'in kararı (otomasyonu araç katmanına devretmek) aynen geçerli.
- `PostToolUse(Edit|Write)` → `tsc --noEmit` kancası **#866'da (2026-12-01) kaldırıldı**; tip kontrolü CI'daki `ci` job'unda.
- `prod-db-guard` (PreToolUse Bash) **#891'de** kapsamı genişletildi, 73 vakalık testle CI'da koşuyor.
- Düz `echo` basan iki hatırlatma kancası modele hiç ulaşmıyordu (PreToolUse/Stop düz çıktısı modele gitmez): commit biçimi hatırlatması `commit-format-reminder.cjs` ile JSON `additionalContext` oldu; UI inceleme hatırlatması Stop'tan `gh pr create` anına taşındı. Yeni `PreCompact` kancası özetlemede korunacakları söyler. Testler: `.claude/hooks/reminder-hooks.test.cjs`.
- ADR'lerin yeri ADR-059 ile `docs/adr/`'ye taşındı.

---

