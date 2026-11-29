---
name: hetzner-deployment
description: Use when provisioning, configuring, or deploying to Hetzner Cloud servers. Covers server creation, Ubuntu 24.04 setup, Nginx, PostgreSQL, PM2, Let's Encrypt SSL, backup strategy, and monitoring.
---

# Hetzner Cloud Deployment

Türk KVKK uyumu için Almanya'da hosting. Ucuz, güvenilir, managed service'ler yok — kendimiz kuruyoruz.

## Server tercihi (başlangıç)

**CX22** (Intel/AMD, shared vCPU):
- 2 vCPU
- 4 GB RAM
- 40 GB NVMe SSD
- 20 TB trafik
- ~5-6 €/ay

Pilot için fazlasıyla yeterli. İlk 10 müşteriye kadar ölçeklenir.

Ölçekleme:
- CX32 (4 vCPU, 8 GB) — 10-30 müşteri
- CX42 (8 vCPU, 16 GB) — 30-100 müşteri
- Sonrası: dedicated CCX24 veya load balancer + multiple app server

## Lokasyon

Nuremberg (NBG) veya Falkenstein (FSN1) — Türkiye'ye en yakın (~50ms latency).

## Provisioning ve yayın (as-built)

> **Otorite:** `docs/ops/deploy.md` + `docs/ops/backup-strategy.md`. Bu skill yalnız yönlendirme; çelişkide runbook kazanır.

- **Kurulum** runbook adımlarıyla yapılır (`deploy.md` §5.0 yeni sunucu reçetesi). Depoda Ansible yok.
- **Yayın:** lokal `git push prod main` → sunucuda `pos-release deploy main` (2026-11-24 cutover, ADR-047, `deploy.md` §11.2). Geri alma: `pos-release rollback` (§11.3). `/opt/restoran-pos`'ta `git pull` + `pm2 restart` akışı artık kullanılmaz.
- **Alan adı:** tek alan adı; Nginx `/api` önekini strip'leyip API'ye geçirir (`deploy.md` §1, §11.4). `api.`/`admin.` alt alan adı ve ayrı admin uygulaması yok — web `apps/web`.
- **Migration:** `pos-release deploy` yedeği kendisi alır; `node-pg-migrate down` asla (ADR-049).

## Backup stratejisi

### PostgreSQL — as-built (ADR-023 + Amd1)

> ⚠️ **Otorite:** `docs/ops/backup-strategy.md` + `apps/api/scripts/backup/pg-backup.sh`. Bu skill sürüm-üstü kalabilir → komutlar için o dosyaları esas al. (Eski Ansible/cron + `gzip` + `rclone sync` + `b2:` reçetesi KALDIRILDI — ADR-023 Amd1 öncesi + DR-tuzaklıydı.)

- **systemd timer** (`pg-backup.service` + `pg-backup.timer`, gecelik ~03:00, `User=postgres` peer-auth, `PGHOST` boş) — cron/Ansible DEĞİL.
- Akış: `pg_dump -Fc pos_prod` → **`age` ile şifrele** (gzip DEĞİL; PII at-rest) → lokal `/var/backups/postgres` → **`rclone copy`** off-site → prune.
- Off-site: **Hetzner Storage Box** (Almanya/KVKK; `storagebox:` SFTP — B2/S3 DEĞİL). ⚠️ **`rclone sync` YASAK** → `copy` + `delete --min-age 180d` (sync = mirror = off-site'ı local retention'a düşürür = DR veri-kaybı tuzağı, ADR-023 Amd1).
- **`age` private key: parola yöneticisi + offline + SUNUCUDAN SİLİNİR** (public `AGE_RECIPIENT` env'de; kayıp = tüm yedek çöp).
- Retention: lokal 14 gün · off-site 180 gün (GFS 14/8/6 inceltme = v5.1).

**As-built (Session 85):** Storage Box **BX11 `u628233.your-storagebox.de`** (Falkenstein), SSH-key auth, systemd aktif, ilk yedek + restore drill ✓. Kurulum/go-no-go: `backup-strategy.md` §4.0/§8/§9.

### Point-in-time recovery (PITR)
Phase 2'de WAL archiving + pgBackRest ile PITR eklenir. Pilot için daily dump yeterli.

## Monitoring

- **Uptime**: Uptime Robot (ücretsiz) — dışardan ping
- **Application**: Sentry (hata izleme, self-hosted veya cloud)
- **Metrics**: Prometheus + Grafana (self-hosted, ikinci mini server)
- **Logs**: Loki (Grafana tarafından)
- **Alerts**: Slack webhook veya Telegram bot

## Environment config

- Değişken listesi: `docs/ops/deploy.md` §3 (`/etc/restoran-pos/api.env`, 600); üretim kaydı `/root/pos-secrets.env` (§2).
- Rotasyon: yıllık, Ocak'ın ilk Pazartesi gecesi (ADR-050, `deploy.md` §12).
- Sırlar ekrana, sohbete veya RustDesk'e yapıştırılmaz; sunucu dışına çıkması gereken anahtar **dosya** olarak taşınır (`deploy.md` §12).

## DR (Disaster Recovery) plan

Senaryo: server çöktü.
1. Hetzner Cloud Console'dan snapshot'tan yeni server (5 dk)
2. DNS TTL düşük tutulur (300sn), IP değiştir (5 dk)
3. Latest backup restore (gerekirse, 10-30 dk)
4. Toplam RTO: ~30-45 dakika
5. RPO: son daily backup + WAL (v1'de WAL yok, pilot için kabul)

## Cost tracker

Beklenen aylık:
- CX22: 5.83 €
- Domain: 1 €
- SSL: 0 € (Let's Encrypt)
- Backup storage (Storage Box 1TB): 3.81 €
- Monitoring (Uptime Robot free + self-hosted): 0 €
- Sentry (ücretsiz tier): 0 €
- Toplam: **~11 €/ay**

10 müşteriyle CX32'ye geç: +10 €/ay. 100 müşteriyle CX42: +30 €/ay.
