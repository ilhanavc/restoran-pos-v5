# Git Akışı

## Model: Trunk-based development

- `main` her zaman deploy edilebilir durumda
- Feature'lar kısa ömürlü (< 3 gün) feature branch'lerde
- Uzun süren değişiklikler → feature flag + trunk'a sık merge

## Branch adlandırma

- `feat/<kısa-açıklama>` — yeni özellik
- `fix/<kısa-açıklama>` — hata düzeltme
- `refactor/<kısa-açıklama>` — davranış değişmeden iç yapı değişimi
- `chore/<kısa-açıklama>` — build, deps, config
- `docs/<kısa-açıklama>` — sadece doküman

Örnek: `feat/order-split-check`, `fix/printer-utf8-encoding`

## Conventional Commits

Her commit mesajı:
```
<type>(<scope>): <özet>

<isteğe bağlı gövde>

<isteğe bağlı footer>
```

**Type'lar**: `feat`, `fix`, `refactor`, `chore`, `docs`, `test`, `build`, `ci`, `perf`, `style`

**Scope örnekleri**: `api`, `web`, `mobile`, `print-agent`, `caller-bridge`, `db`, `ops`, `adr`

**Breaking change**: footer'da `BREAKING CHANGE: <açıklama>`

Örnekler:
```
feat(domain/order): support split check across multiple customers

fix(print-agent): handle cp857 codepage on escpos printers

chore(deps): bump express to 5.0.1
```

## PR süreci

1. **Issue** önce açılır (feature veya bug)
2. **Branch** oluşturulur, değişiklik yapılır
3. **Commit'ler atomik** — her commit kendi başına anlamlı
4. **Push + PR** açılır, PR template doldurulur
5. **CI geçer** (lint, typecheck, test, build)
6. **Self-review**: kendi PR'ına git, her değişikliği tekrar oku
7. **Sub-agent review'ları**: PR tipine göre ilgili sub-agent'lar çağrılır
8. **Merge**: squash-merge (tek commit main'e gider), commit mesajı PR başlığı olur
9. **Branch silinir** (GitHub otomatik)

## PR template

Her PR şu başlıkları içerir:

```markdown
## Ne
<değişikliğin bir cümlelik özeti>

## Neden
<hangi gereksinimi/bug'ı/ADR'yi karşılıyor, linkle>

## Nasıl test edildi
<unit/integration/E2E test listesi + varsa manuel test adımları>

## DoD checklist
- [ ] docs/engineering/definition-of-done.md geçildi
- [ ] İlgili sub-agent review'ları alındı
- [ ] CHANGELOG.md güncellendi

## Ekran görüntüleri / kanıt
<UI değişikliği varsa before/after>
```

## Branch koruma (main)

**Makine-enforce (GitHub branch protection — OPS-7, DD Kova A):**
- ✅ **Required status checks** — merge için yeşil olması ZORUNLU: `ci` (typecheck/lint/test/build) + `Playwright Smoke (Chromium)`. Kırmızı CI ile merge **imkânsız**.
- ✅ **enforce_admins = true** — admin (tek geliştirici) dahil kimse korumadan muaf değil; kırmızı/takılı required check hotfix'i de bloklar.
- ✅ Force-push ve branch silme kapalı (`allow_force_pushes=false`, `allow_deletions=false`).
- Not: `migration-check` path-filtreli (`packages/db/**`) olduğu için required YAPILMAZ — path-filtreli required check, o path'e dokunmayan PR'ı sonsuza dek "expected" durumunda bloklar (GitHub tuzağı). Aynı sebeple `caller-bridge` (.NET) da required değil.

**Konvansiyon (araç zorlamaz, disiplin gerektirir):**
- PR review: sub-agent ile self-review (architect/security/qa/hci) — `required_approving_review_count=0`, yani araç bloklamaz ama CLAUDE.md gate'leri gereği yapılır.
- Branch up-to-date (`strict=false` — merge öncesi rebase önerilir, zorunlu değil; solo-dev re-run sürtünmesini azaltır).
- Conversation'ları çözme (`required_conversation_resolution=false`).

## Semver ve release

- API/web yayını `pos-release` sürüm id'siyle (ADR-047, `docs/ops/deploy.md` §11); print-agent `print-agent-v*` tag'iyle (MSI workflow); mobil EAS build/OTA (`docs/ops/mobile-release.md`). Changesets kurulu değil
- Major bump → mutlaka ADR
- Pre-release: `1.2.3-beta.1` (pilot için)

## Rebase vs merge

- Feature branch'ini güncel tutmak için: rebase (`git pull --rebase origin main`)
- Main'e: squash-merge (GitHub UI)
- Force push sadece kendi feature branch'ine

## Commit imzalama

- **Bugünkü gerçek (2026-12-05 ölçüldü):** yerel `commit.gpgsign` **kapalı**, dal commit'leri imzasız. `main`'e giren her commit GitHub squash-merge imzasını taşır (dal koruması + squash-merge). Önceki "zorunlu, `commit.gpgsign = true`" ifadesi uygulanmıyordu.
- Yerel imzalamayı açmak (SSH anahtarıyla `gpg.format=ssh`) ayrı bir karar; açılırsa bu madde güncellenir.

## .gitattributes

- LF line ending (Windows'ta bile)
- Binary file'lar LFS'e (büyük image, video vb. varsa)

## Release notları

Her release için:
- `CHANGELOG.md` — Keep a Changelog formatı
- GitHub Release — tag'a bağlı, CHANGELOG'dan otomatik
- Pilot müşteri için: sade Türkçe "Yenilikler" dokümanı
