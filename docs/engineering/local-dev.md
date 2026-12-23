# Lokal Geliştirme Kurulumu

Bu doküman yeni bir geliştirici makinesinde repo'yu çalışır hâle getirmek için adım adım talimatları içerir. Phase 1 sonu itibarıyla auth akışı (login → me → refresh → logout) bu adımlar takip edilerek uçtan uca smoke edilebilir.

> Üretime kapalı: Bu doküman dev makinesi içindir. `admin1234` gibi sabit dev-credential'ları **prod'a gitmez**. Seed script `NODE_ENV=production` ortamında otomatik bloklanır (`ALLOW_SEED=true` opt-in gerekir).

## Önkoşullar

| Araç           | Versiyon                  | Doğrulama                      |
| -------------- | ------------------------- | ------------------------------ |
| Node.js        | 22.11.x (LTS), 22.x serisi | `node --version`               |
| pnpm           | 9.x                       | `pnpm --version`               |
| Docker Desktop | son sürüm                 | `docker --version` ve daemon ayakta |
| Git            | herhangi modern           | `git --version`                |

Windows'ta path uzunluk sınırı problem çıkarabilir; gerekirse `git config --system core.longpaths true`.

## 1. Bağımlılıklar

Repo kökünde:

```bash
pnpm install
```

Workspace'lerin tamamı tek `pnpm install` ile kurulur (Turborepo + pnpm workspaces).

## 2. Postgres'i ayağa kaldır

Repo kökünde `docker-compose.yml` Postgres 17 servisini tanımlar.

```bash
docker compose up -d
```

Hazır olduğunu doğrula:

```bash
docker compose logs postgres | grep "ready to accept connections"
```

Ortam değişkenleri `apps/api/.env` dosyasından okunur (`apps/api/.env.example` örneğinden kopyala). İki JWT değeri **ayrı** ve en az 32 karakter olmalı.

## 3. Migration'ları çalıştır

`migrate` komutu bağlantıyı **yalnız `DATABASE_URL`'den** alır (`MIGRATOR_DATABASE_URL`'e bakmaz). İlk koşum docker'ın `postgres` kullanıcısıyla yapılır; rolleri 000 numaralı migration girişsiz (`NOLOGIN`) oluşturur:

```bash
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/pos_dev pnpm --filter @restoran-pos/db migrate
```

Uygulamanın canlıdaki gibi kısıtlı rolle çalışması için role **yalnız yerelde** giriş izni ver ve `apps/api/.env`'deki `DATABASE_URL`'i ona yönelt (N-202):

```bash
docker compose exec postgres psql -U postgres -d pos_dev -c "ALTER ROLE app_tenant LOGIN PASSWORD 'yerel'"
```

## 4. Seed (dev fixture)

Migration'lar bittikten sonra (ayrıcalıklı bağlantıyla):

```bash
MIGRATOR_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/pos_dev pnpm --filter @restoran-pos/db seed
```

Seed idempotent: aynı sabit UUID'ler `ON CONFLICT DO NOTHING` ile korunur, ikinci çalıştırma "0 inserted" çıktısı verir.

Seed içeriği:

- 1 tenant: `Demo Restoran`
- 1 admin user: `admin@local.test` / `admin1234` (bcrypt cost 12 ile hash'lenir)
- 5 masa (kod: `1` … `5`)
- 3 kategori (Yemek, İçecek, Tatlı)
- 5 ürün (Karışık Pide 150 ₺, Mercimek Çorbası 80 ₺, Adana Kebap 220 ₺, Ayran 35 ₺, Sütlaç 65 ₺)

Guard: `NODE_ENV=production` iken seed sadece `ALLOW_SEED=true` env'i de set edilirse çalışır. Aksi hâlde `[seed] blocked` mesajıyla `exit 1`.

## 5. API ve web'i başlat

Ortak paket önce derlenir; temiz ağaçta `dist` yoktur ve API açılmaz:

```bash
pnpm --filter @restoran-pos/shared-types build
pnpm --filter @restoran-pos/api dev     # 3001
pnpm --filter @restoran-pos/web dev     # ayrı terminal; ekranda yazan adres
```

Health endpoint:

```bash
curl -i http://localhost:3001/health
```

`200` ve JSON cevabı bekleniyor.

## 6. Manuel smoke senaryosu — auth akışı

İstekler **web sunucusu üzerinden** (`/api/...`) gider: yenileme çerezinin yolu `/api/auth`'tur, doğrudan 3001'e giden istekte curl onu göndermez (N-203). Port farklıysa `BASE`'i değiştir: `BASE=http://localhost:5173/api`.

`cookies.txt` aynı klasörde oluşturulup adımlar arası taşınır. Beklenen sonuçlar her adımda yazılı; bir adım kırmızıysa Phase 1 exit edilmemiş demektir.

```bash
# 1) Login — 200 + accessToken + Set-Cookie: refresh_token=...
curl -i -X POST "$BASE"/auth/login \
  -H "Content-Type: application/json" \
  -c cookies.txt \
  -d '{"email":"admin@local.test","password":"admin1234"}'
```

`response.accessToken` değerini bir kabuk değişkenine al (örn. `ACCESS=$(...)`).

```bash
# 2) Me — 200, user.email = admin@local.test
curl -i "$BASE"/auth/me \
  -H "Authorization: Bearer $ACCESS"
```

```bash
# 3) Refresh — 200 + yeni accessToken (rotated)
curl -i -X POST "$BASE"/auth/refresh \
  -b cookies.txt -c cookies.txt \
  -H "X-Refresh-Request: 1"
```

Yeni token'ı `ACCESS` olarak güncelle.

```bash
# 4) Me yeni token ile — 200
curl -i "$BASE"/auth/me \
  -H "Authorization: Bearer $ACCESS"
```

```bash
# 5) Logout — 200 + cookie clear
curl -i -X POST "$BASE"/auth/logout \
  -b cookies.txt -c cookies.txt
```

```bash
# 6) Refresh tekrar denenirse 401 (cookie temizlendi)
curl -i -X POST "$BASE"/auth/refresh \
  -b cookies.txt \
  -H "X-Refresh-Request: 1"
```

`401 AUTH_REFRESH_INVALID` beklenir.

## Sorun giderme

- **`ECONNREFUSED localhost:5432`** — Postgres container ayakta değil, `docker compose ps` ile kontrol et.
- **`role "migrator" does not exist`** — `000_init.sql` çalışmamış, fresh DB üzerinde migrate'i baştan çalıştır.
- **Seed `tenants_pkey` çakışması yerine "0 inserted"** — beklenen davranış (idempotent).
- **`401 AUTH_INVALID_CREDENTIALS` adım 1'de** — seed çalışmamış veya `password_hash` farklı bir cost ile üretilmiş; `pnpm --filter @restoran-pos/db seed` baştan çalıştır.
