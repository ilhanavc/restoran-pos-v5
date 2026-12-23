## ADR-010 — Socket.IO Realtime Strategy

- **Statü:** Accepted
- **Tarih:** 2026-04-28
- **İlgili sprint:** Phase 2 Sprint 7, Görev 25 (active-plan); Görev 26 + 27 implementer DoD
- **Cross-ref:** ADR-002 §2 (token taşıma), §3 (access TTL 30 dk), §4 (RTR), §6 (RBAC matrix), §9 (JWT payload); ADR-003 §6 (tenant_id ilkesi), §6.5 (composite UNIQUE/FK), §13 (retention); ADR-006 §2 (error envelope), §4 (DB→Domain mapping), §5 (error code registry), §6 (stability guarantee), §8 (Socket.IO error events kapsam dışı bırakılmıştı — bu ADR'de **resolve**); ADR-009 (areas event ismi pattern); Charter Phase 2 madde 2 (per-tenant room, role-based subscription)

### §1 — Bağlam ve İlkeler

Phase 3 KDS (mutfak ekranı) ve Phase 4 mobil garson uygulaması Socket.IO üzerinden push event'lere bağlı (`orders.created`, `orderItems.statusChanged`, `tables.statusChanged`, `payments.recorded` vb.). Charter Phase 2 madde 2 "WebSocket altyapısı: per-tenant room, role-based subscription" Sprint 7'de unblock edilir.

ADR-006 §8 "Socket.IO error events" kalemini Phase 2 ilk realtime endpoint'ine bırakmıştı. **Bu ADR §6'da resolve edilir** (forward-ref kapatıldı).

Çekirdek ilkeler:

1. **Tek tenant MVP, multi-tenant'a hazır:** ADR-003 §6 `tenant_id` zorunluluğu realtime layer'a da uygulanır. **Cross-tenant event leak kabul edilemez** (KVKK + multi-tenant izolasyon).
2. **Auth ADR-002'ye paralel:** JWT access token (30 dk) realtime handshake'in **tek** auth mekanizması. Refresh akışı REST tarafında (`POST /auth/refresh`) — socket-level refresh **yok**.
3. **i18n-key zorunlu:** Realtime payload'larında Türkçe metin yok. Status değerleri enum (`'preparing' | 'ready'`), hata mesajları `message_key` (ADR-006 §2 envelope formuna paralel).
4. **YAGNI / kapsam kilidi:** Single-instance MVP. Redis adapter, message queue, persisted event log **bu sprint dahil değil** — phase trigger §5'te. *(İleri-referans 2026-11-25: tek sürecin güncelleme kesintisine etkisi ve "sıfır kesinti"nin bu yüzden reddi → ADR-050 K1/Alternatif C.)*
5. **Defansif default'lar:** Socket.IO sane defaults korunur (heartbeat, reconnect backoff); customization yalnız restoran ortamına özgü gerekçeyle.

---

### §2 — Karar 1: Transport stratejisi

**Karar:** **Socket.IO default transport — WebSocket öncelikli, HTTP long-polling fallback aktif.**

- Server: `transports` listesi default (`['polling', 'websocket']`); upgrade WebSocket'e açık.
- Client (web + Expo): default config; `transports` override **yok**.

**Gerekçe:**

- Restoran lokal LAN modern tarayıcı + iOS/Android Expo Dev Client — WebSocket büyük ihtimalle her zaman çalışır.
- Polling fallback **sıfır maliyet**: Socket.IO upgrade önce polling ile handshake yapar, başarılı olursa WebSocket'e yükselir. WebSocket-only (`transports: ['websocket']`) konfigürasyonu sticky-session sorununu öne çeker (Phase 4+ Redis adapter eşiğinde) ve mobil ağ flakiness'inde reconnect süresini uzatır.
- Phase 4'te restoran dışı (3G/4G) veya kurumsal proxy senaryosu doğarsa polling savunma katmanı olur. Çıkarmanın gerekçesi yok.

**Reddedilen alternatifler:**

- **WebSocket-only (`transports: ['websocket']`):** Marjinal RTT iyileştirmesi karşılığında reconnect ve bazı proxy senaryolarında brittle. Reddedildi.
- **Polling-only:** WebSocket'i kapatmak modern istemcilerde anlamsız bandwidth/latency cezası. Reddedildi.

---

### §3 — Karar 2: JWT auth handshake

**Karar:** **JWT access token Socket.IO `auth` payload üzerinden taşınır; handshake middleware'inde verify edilir.**

#### §3.1 Token taşıma

- **Web + Mobile:** Connect sırasında `io(url, { auth: { token: <accessToken> } })` (Socket.IO standart `auth` field'ı).
- Cookie kullanılmaz: ADR-002 §2 web'de cookie sadece `/auth/refresh` `Path` scope'unda; realtime için ayrı cookie genişletmek auth surface'i şişirir. **Bearer-equivalent `auth` payload tek standart**.
- Server tarafı middleware: `io.use((socket, next) => { ... })` içinde `socket.handshake.auth.token` parse edilir, `verifyAccessToken()` (ADR-002 §9 HS256 + `kid: "v1"`) çağrılır, claim'ler `socket.data.user = { sub, tenant_id, role, jti }` olarak attach edilir.

#### §3.2 Reconnect ve token expiry

- **Access token süresi 30 dk (ADR-002 §3).** Reconnect sırasında token süresi dolmuşsa handshake middleware **`AUTH_TOKEN_INVALID`** (ADR-006 §5.1) ile reddeder (`next(new Error(...))` + structured payload — §6).
- **Client davranışı:** Disconnect reason `AUTH_TOKEN_INVALID` ise client önce REST `POST /auth/refresh` çağırır (ADR-002 §4.3 RTR), yeni access token alır, ardından socket'i yeni token ile reconnect eder. **Socket-level refresh akışı yok** (auth surface tek REST'te tutulur — ADR-002 hizalaması).
- **Proaktif refresh:** Client `exp - 60s` kala socket'i `disconnect()` + REST refresh + `connect()` yapar (ADR-002 §3 axios interceptor pattern realtime'a uyarlanır). Implementer bu davranışı `apps/api/src/realtime/client.ts` (Phase 3 brief — bu ADR kapsamı dışı) içinde belirler; **server-side bu davranışı varsayar, push etmez**.

#### §3.3 Tenant claim doğrulama

- Tenant claim **handshake'te bir kez** doğrulanır (`socket.data.user.tenant_id` set edildikten sonra). Her event'te tekrar verify yapılmaz — `socket.data.user` immutable, `socket.disconnect()` olana kadar geçerli.
- Ancak emit/subscribe path'lerinde **room ismi `socket.data.user.tenant_id`'den türetilir** (§4) — payload'daki `tenant_id` field'ı **ignore edilir**, server otoriter.

#### §3.4 Makine istemcileri (Print Agent, KDS) kapsam dışı

- ADR-002 §7 `device_credentials` API key tabanı — Print Agent + Kitchen Display realtime'a katılırsa ayrı handshake stratejisi (örn. API key → kısa ömürlü machine JWT) gerekecek. **Bu ADR insan istemcileri için**; makine realtime ihtiyacı doğduğunda ADR-010 amendment veya ayrı ADR.
- KDS web tarayıcıdan kullanılıyorsa: kitchen rolünde insan kullanıcı login → standart JWT akışı. Tablet'i kim kullanıyorsa o kullanıcının session'ı.

**Reddedilen alternatifler:**

- **HTTP cookie-based auth (refresh cookie WS handshake'te taşınsın):** Cookie scope `/auth/refresh` ile sınırlı (ADR-002 §2); WS handshake için ayrı cookie path açmak auth surface'i çoğaltır. Reddedildi.
- **Socket-level refresh (custom `auth.refresh` event):** İki refresh path (REST + socket) drift riski. ADR-002 §4 RTR akışı tek noktada kalmalı. Reddedildi.
- **Query string token (`?token=...`):** Token URL'de loglanır (proxy, access log) — ADR-002 §2 "localStorage yasak" risk profilinin paraleli. Reddedildi.

---

### §4 — Karar 3: Namespace ve room stratejisi

**Karar:** **Tek namespace `/realtime`; per-tenant zorunlu room + per-role opsiyonel room + per-user opsiyonel room. Default namespace `/` kullanılmaz.**

#### §4.1 Namespace

- **`/realtime` ayrı namespace.** Default namespace `/` kullanılmaz.
- **Gerekçe:** Default namespace'te yanlışlıkla `socket.broadcast.emit()` çağrısı tüm bağlı client'lara gidebilir (room dışı). Ayrı namespace + zorunlu room pattern'i ile **"namespace'e bağlı her socket bir room'a join olmuş olmalı"** invariant'ı server-side enforce edilir (handshake middleware'inde `socket.join(...)` çağrılır, eksikse disconnect).

#### §4.2 Room hiyerarşisi

Handshake'te otomatik join:

1. **`tenant:${tenantId}`** — zorunlu, **her socket bu room'a join olur**. Cross-tenant izolasyon temel garantisi.
2. **`tenant:${tenantId}:role:${role}`** — zorunlu, role-bazlı broadcast için (örn. KDS event'i sadece `kitchen` ve `admin` rolüne).
3. **`tenant:${tenantId}:user:${userId}`** — zorunlu, per-user routing için (örn. waiter'a kendi siparişinin payment confirmation'ı, admin force-logout sinyali).

Server tarafında broadcast pattern'leri:

- `io.of('/realtime').to(\`tenant:${tenantId}:role:kitchen\`).emit('orderItems.statusChanged', payload)` — sadece o tenant'ın mutfağı.
- `io.of('/realtime').to(\`tenant:${tenantId}:user:${userId}\`).emit('auth.forceLogout', payload)` — admin force-logout (ADR-002 §5 senaryosu).
- **`io.emit(...)` veya `socket.broadcast.emit(...)` doğrudan yasak** — code review + lint kuralı: tüm emit çağrıları `to(...)` ile room'a kısıtlı (Görev 26 implementer DoD; ESLint custom rule veya `apps/api/src/realtime/emit.ts` wrapper helper).

#### §4.3 Cross-tenant izolasyon enforcement

- Handshake middleware'inde `socket.join(\`tenant:${tenantId}\`)` deterministic. Client `socket.emit('join', { tenantId: 'X' })` gibi bir custom join yapamaz — server otoriter, client room'a manuel join etmez.
- Test stratejisi (Görev 26 DoD): cross-tenant leak integration test — tenant A user'ı tenant B room'una hiçbir koşulda join olamaz; tenant B'ye broadcast edilen event tenant A socket'ine gelmez.

**Reddedilen alternatifler:**

- **Sadece per-tenant room (rolesüz):** Mutfağa ödeme event'i, kasiyere KDS detay event'i sızar — gereksiz bandwidth + UI noise + permission skew. Reddedildi.
- **Per-tenant namespace (`/tenant-${id}`):** Dynamic namespace pattern Socket.IO'da destekli ama her tenant için ayrı middleware lifecycle = operational karmaşıklık + Redis adapter Phase 4'te dynamic namespace × room kombinasyonu daha pahalı. Statik tek namespace + room hiyerarşisi tercih. Reddedildi.
- **Default namespace `/`:** §4.1 gerekçe — invariant zayıf. Reddedildi.

---

### §5 — Karar 4: Reconnect davranışı + missed event recovery

**Karar:** **Socket.IO default reconnect (exponential backoff 1s → 5s, infinite attempts) korunur. Missed event recovery client-side `since` timestamp ile REST refetch (Phase 3 KDS + Phase 4 mobile brief'inde detay).**

#### §5.1 Reconnect

- Server: default `pingInterval=25s, pingTimeout=20s` (§7 — bu ADR'de değiştirilmez; restoran LAN için yeterli).
- Client: default `reconnection=true, reconnectionDelay=1000, reconnectionDelayMax=5000, reconnectionAttempts=Infinity`.
- **Gerekçe:** 1s → 5s pencere restoran "kısa ağ flapping" senaryosunda hızlı recovery; Infinity attempts gece-gündüz çalışan KDS ekranı için doğru (manuel reload gerekmez).

#### §5.2 Missed event recovery

- **Server-side queue / persisted event log YOK** (MVP YAGNI — kapsam dışı).
- **Client-side recovery pattern:** Reconnect başarılı olduğunda client REST endpoint'ine `?since=<lastEventTimestamp>` query ile delta refetch yapar (örn. KDS reconnect → `GET /orders?status=open&since=...` → eksik order item'ları çeker).
- Bu pattern Phase 3 KDS endpoint brief'i ve Phase 4 mobile brief'inde detaylanır — bu ADR yalnız "server-side queue yok, client refetch sorumlu" kuralını kilitler.
- **Trade-off kabul:** ~1-5s reconnect penceresinde gelen 1-2 event'ı client kaçırabilir; reconnect sonrası refetch ile kapanır. Sipariş/ödeme **kritik** path'lerde event'a güvenilmez — ack ve REST GET tek doğruluk kaynağı (§8).

#### §5.3 Phase 4+ Redis adapter trigger

`@socket.io/redis-adapter` ne zaman tetiklenir:

- **Trigger 1 (ölçek):** Concurrent socket sayısı > **500** veya birden fazla API instance (PM2 cluster mode > 1 worker veya horizontal scale).
- **Trigger 2 (phase):** Phase 5 multi-tenant pilot (2-3 tenant aktif) + 1 instance darboğaz.
- **MVP durum:** Tek tenant, ~30 concurrent socket (25 masa + KDS + admin), tek PM2 worker. **Redis adapter dep eklenmez bu sprint.**
- Trigger karşılandığında: ayrı ADR (ADR-XXX Redis adapter + sticky session + cross-instance broadcast contract). Bu ADR'de dep listesi açılmaz.

**Reddedilen alternatifler:**

- **Custom backoff (500ms → 30s):** Default 1-5s pencereyi daha agresif yapmak server'a reconnect storm yükler (network outage senaryosunda); 30s max kullanıcıyı uzun süre offline bırakır. Default sane. Reddedildi.
- **Server-side persisted event log (Redis Streams / DB tabanlı):** YAGNI — MVP single-instance. Phase 4+ Redis trigger ile birlikte değerlendirilir. Reddedildi.

---

### §6 — Karar 5: Error event envelope (ADR-006 §8 forward-ref kapatıldı)

**Karar:** **Realtime hataları iki kanaldan döner: (a) handshake disconnect → `connect_error` event ile structured payload; (b) event ack callback → `{ ok: false, error: { code, message_key, details? } }`. Envelope ADR-006 §2 ile uyumlu.**

#### §6.1 Handshake hataları (auth fail vb.)

Server middleware'inde:

```ts
io.of('/realtime').use((socket, next) => {
  try {
    const claims = verifyAccessToken(socket.handshake.auth.token);
    socket.data.user = claims;
    next();
  } catch (e) {
    const err = new Error('AUTH_TOKEN_INVALID');
    // @ts-expect-error Socket.IO accepts data on Error
    err.data = { code: 'AUTH_TOKEN_INVALID', message_key: 'error.auth.tokenInvalid' };
    next(err);
  }
});
```

Client tarafı `socket.on('connect_error', (err) => { /* err.data = { code, message_key } */ })` yakalar. ADR-006 §2 envelope ile **shape-uyumlu** (`code` + `message_key`); HTTP envelope `{ error: { code, ... } }` wrap'i Socket.IO `Error.data` mekanizmasına paralel.

Disconnect reason kullanılmaz (Socket.IO disconnect reason'ları transport-level: `'io server disconnect'`, `'transport close'` vb.) — bunlar **structured error code değil**. Auth fail senaryosunda client `connect_error` event'inden `err.data.code`'u okur.

#### §6.2 Event ack hataları

Bir event server tarafında reddedilirse (örn. permission yetersiz, validation fail), ack callback ile:

```ts
socket.on('orders.update', (payload, ack) => {
  const parsed = OrderUpdateSchema.safeParse(payload);
  if (!parsed.success) {
    return ack({ ok: false, error: { code: 'VALIDATION_ERROR', message_key: 'error.validation.failed', details: { fields: ... } } });
  }
  // ...
  ack({ ok: true, data: result });
});
```

Ack envelope contract:

```ts
type RealtimeAck<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message_key: string; details?: unknown } };
```

ADR-006 §5 error code registry **paylaşılır**: `VALIDATION_ERROR`, `ACCESS_DENIED`, `RESOURCE_NOT_FOUND`, vb. realtime ack'lerde **aynı kodlar** kullanılır. **Yeni realtime-spesifik kod yok** bu ADR'de — gerektikçe ADR-006 §5.2'ye eklenir (stability guarantee §6).

#### §6.3 Server-initiated push'lar hata taşımaz

`io.to(...).emit('orders.created', payload)` gibi server push'ları **hata vehicle değil**. Hata yalnız (a) handshake `connect_error` veya (b) client→server event'in ack callback'iyle döner.

**Reddedilen alternatifler:**

- **Custom `error` event (`socket.emit('error', envelope)`):** Socket.IO'da `error` event ismi reserved'a yakın; default ack mekanizması daha idiyomatik. Reddedildi.
- **Disconnect reason'a code gömme (`socket.disconnect('AUTH_TOKEN_INVALID')`):** Reason field string limit + transport-level reason'larla karışır. Reddedildi.

**Resolve:** ADR-006 §8 "Socket.IO error events — Phase 2 ilk realtime endpoint'inde, ayrı karar" forward-ref **bu §6'da kapatıldı**. ADR-006 amendment satırı (Sprint 7 implementer Görev 26 DoD'da): "ADR-010 §6 ADR-006 §8 forward-ref'i resolve etti."

---

### §7 — Karar 6: Heartbeat / timeout

**Karar:** **Socket.IO default `pingInterval=25000, pingTimeout=20000` korunur.**

- Restoran LAN ortamında yeterli.
- Mobil 3G/4G senaryosunda (Phase 4) 25s ping aralığı NAT timeout'larından (~30s) güvenle önde — connection alive kalır.
- Reverse proxy (Nginx vb.) tarafında WebSocket idle timeout `> 60s` olmalı; bu ADR'nin gerektirdiği konfigürasyon Phase 2 deploy ADR'sinde (forward-ref) belgelenir.

**Reddedilen alternatifler:**

- **Daha agresif (`pingInterval=10s`):** Bandwidth + battery (mobil) maliyeti gereksiz. Reddedildi.
- **Daha gevşek (`pingInterval=60s`):** NAT timeout riski. Reddedildi.

---

### §8 — Karar 7: Event ack stratejisi

**Karar:** **Server→client broadcast push: fire-and-forget (no ack). Client→server kritik event'ler (`orders.*`, `payments.*`, `tables.*` mutation): ack zorunlu — ama gerçek doğruluk kaynağı REST. Realtime UI optimizasyonu için, persistence için değil.**

#### §8.1 Server→client broadcast

- `io.to(...).emit('orders.created', payload)`, `'orderItems.statusChanged'`, vb. — **ack callback yok**.
- Client missed event'i §5.2 reconnect refetch ile telafi eder.

#### §8.2 Client→server kritik event'lerde ack

- Sipariş/ödeme/masa state değiştiren client→server event'lerde ack callback (`{ ok: true, data } | { ok: false, error }`) **zorunlu**.
- **Ama realtime mutation primary path DEĞİL.** Sipariş oluşturma, ödeme alma, vb. **REST endpoint'i ile** yapılır (ADR-006 envelope, audit, idempotency güvencesi). Realtime ack pattern'i sadece UI optimistic update doğrulaması için.
- **Slogan:** "Realtime push UI'yi günceller, REST DB'yi günceller. İki kanal birbirinin yedeği değil — her ikisinin de tek doğruluk kaynağı PostgreSQL."

#### §8.3 Idempotency

Realtime event'lerde idempotency key MVP'de yok (REST tarafında ADR-006 §5.3 rezerv). Reconnect refetch pattern'i (§5.2) yeterli — duplicate broadcast UI tarafında `event_id` (UUID) deduplication ile filtrelenir; `event_id` payload contract'ı §11.2'de.

**Reddedilen alternatifler:**

- **Tüm broadcast'ler ack ile (delivery guarantee):** Socket.IO ack broadcast destekli ama N client'a ack beklemek throughput'u öldürür. Reddedildi.
- **Realtime mutation primary (REST yedek):** State değiştiren akışın audit/transaction güvencesi REST'te. Reddedildi.

---

### §9 — Karar 8: Connection limits

**Karar:** **MVP'de hard limit yok; soft monitor + alert var. Per-tenant max 200 concurrent socket warning eşiği. Per-user concurrent connection limit yok (1 user multi-cihaz serbest).**

- 25 masa restoran, 200 eşiği rahat marj (~6× kapasite).
- Per-user limit yok: garson telefon + tablet + arka kasa eş zamanlı kullanabilir.
- Per-IP limit MVP'de yok — restoran tek IP'den (NAT) tüm cihazlar geliyor.
- DoS koruması: API gateway / reverse proxy seviyesinde (Phase 2 deploy ADR forward-ref); Socket.IO katmanında MVP'de yok.
- Monitoring: `socket.io.engine.clientsCount` Sentry breadcrumb veya pino log (ADR-003 §13.2.G observability ADR forward-ref) — eşik aşıldığında warning.

**Reddedilen alternatifler:**

- **Per-user max 1 connection:** Multi-cihaz UX'i kırar. Reddedildi.
- **Hard rate limit (WS message/s):** YAGNI — MVP'de ölçüm yok. Phase 4'te observability ADR sonrası değerlendirilir. Reddedildi.

---

### §10 — Karar 9: CORS / origin allowlist

**Karar:** **Socket.IO `cors.origin` REST `WEB_ORIGIN` env değişkeniyle aynı allowlist'e bağlı. Wildcard `*` yasak.**

```ts
const io = new Server(httpServer, {
  cors: {
    origin: process.env.WEB_ORIGIN!.split(','),  // explicit allowlist
    credentials: false,                           // realtime cookie kullanmıyor (§3)
    methods: ['GET', 'POST'],
  },
  path: '/realtime/socket.io',
});
```

- `credentials: false` çünkü §3 cookie kullanılmaz; Bearer-equivalent `auth` payload'a güvenir.
- ADR-002 §2 "CORS allowlist tek explicit web origin'e kilitlenir" kuralı realtime'a da uygulanır. **Wildcard hiçbir env'de açılmaz.**
- Path `/realtime/socket.io` (default `/socket.io` yerine) — reverse proxy routing ve mevcut REST `/auth/*`, `/orders/*` route'larıyla görsel ayrım.

**Reddedilen alternatifler:**

- **CORS açık (`origin: '*'`):** ADR-002 §2 paralel kuralı bozar. Reddedildi.
- **`credentials: true`:** Cookie kullanılmıyor; gereksiz CORS preflight overhead. Reddedildi.

---

### §11 — Karar 10: Event payload kontratı

**Karar:** **`packages/shared-types/src/realtime.ts` realtime event isimleri + zod schema'larını tek kaynak olarak yayınlar. Event ismi konvansiyonu: `<domain>.<verbPast>` camelCase. Payload zod ile server publish ÖNCE + client receive ÖNCE doğrulanır.**

#### §11.1 Event isim konvansiyonu

`<domain>.<verbPast>` camelCase. Domain ADR-009 (`areas`), ADR-006 §5.2 domain prefix'leriyle hizalı.

Forward-ref event isim listesi (Phase 3 + Phase 4 brief'lerinde detay; bu ADR'de **isim contract'ı** kilit):

| Event ismi | Yön | Kapsam | Phase |
|---|---|---|---|
| `orders.created` | server→client | tenant + role:kitchen, role:cashier, role:admin | Phase 3 |
| `orders.updated` | server→client | tenant + role:* | Phase 3 |
| `orders.closed` | server→client | tenant + role:* | Phase 3 |
| `orderItems.statusChanged` | server→client | tenant + role:kitchen, role:waiter (own), role:admin | Phase 3 |
| `payments.recorded` | server→client | tenant + role:cashier, role:admin | Phase 3 |
| `tables.statusChanged` | server→client | tenant + role:* | Phase 3 |
| `areas.created`/`updated`/`deleted` | server→client | tenant + role:admin (yöneticilik); role:* informational | Phase 3 (ADR-009 ref) |
| `auth.forceLogout` | server→client | tenant + user:${userId} (target only) | Phase 3 (ADR-002 §5) |

**Resmi liste Phase 3 KDS ADR'sinde / Phase 4 mobile ADR'sinde finalize edilir.** Bu ADR yalnız (a) isim konvansiyonu + (b) zod schema bridge + (c) i18n-key kuralı kilitler.

#### §11.2 Payload zorunlu alanlar

Her realtime event payload'ı en az:

```ts
{
  event_id: string;          // UUID v7 (ADR-003 §3) — client-side dedup
  tenant_id: string;         // server otoriter, room'dan türer; client doğrulama amaçlı
  emitted_at: string;        // ISO8601 TIMESTAMPTZ
  // ...domain-specific payload
}
```

- `tenant_id` payload'da bilgi amaçlı; **server room'dan türetir, client'tan gelen `tenant_id` ignore edilir** (§3.3 + §4.3).
- `event_id` reconnect refetch sonrası UI tarafında duplicate filtrelemek için.

#### §11.3 Zod doğrulama (iki taraflı)

- **Server publish öncesi:** `apps/api/src/realtime/emit.ts` wrapper helper payload'ı zod schema ile parse eder; fail → 500 `INTERNAL_ERROR` + log (event yayınlanmaz). Bu wrapper **tek emit path'i** — direkt `io.emit` çağrıları lint kuralıyla yasak (§4.2).
- **Client receive öncesi:** `apps/web/src/realtime/listen.ts` ve `apps/mobile/src/realtime/listen.ts` event handler'larından önce zod parse; fail → log + UI'ya hata göstermez (silent drop, event_id'yi son işlenen olarak markala — refetch tetiklenmez çünkü reconnect değil malformed payload).

#### §11.4 i18n-key kuralı

- Realtime payload'da Türkçe metin **yok**. Status enum (`'preparing' | 'ready' | 'served' | 'cancelled'`), kategori isimleri ID, kullanıcı görünür metin **yok**.
- Hata payload'larında (§6.2) `message_key` kullanılır — UI t() ile çevirir.
- KVKK: telefon last-4 kuralı ADR-002 §4.2 + ADR-003 §13 (call_logs retention 30g) realtime payload'a da uygulanır — `customer.phone_last4: '1234'` formatı; full phone yayınlanmaz.

#### §11.5 Stability guarantee (ADR-006 §6 paralel)

- **Event ismi + payload schema v5.x içinde değişmez.** Field eklemek geriye uyumlu (client ignore eder), field silmek/yeniden adlandırmak breaking — yeni event ismi gerektirir (örn. `orders.createdV2`).
- ADR-006 §6 error code stability ile aynı kural realtime contract'ına uygulanır.

**Reddedilen alternatifler:**

- **Event ismi `<domain>:<verb>` (kebab/colon):** Socket.IO docs noktayı önerir; toolchain (TypeScript event map) `.` ile daha rahat. Reddedildi.
- **Payload format JSON Schema (zod yerine):** Monorepo zaten zod (ADR-002, 003, 006) — toolchain birliği. Reddedildi.

---

### §12 — Test stratejisi (Görev 26 + 27 implementer DoD ipuçları)

Bu ADR test detayını yazmaz; implementer brief input olarak alır:

1. **Handshake auth:** Geçerli token → connect ✓. Expired token → `connect_error` `AUTH_TOKEN_INVALID`. Eksik token → `connect_error` `AUTH_BAD_REQUEST`.
2. **Tenant izolasyonu (KVKK kritik):** Tenant A kullanıcısı `tenant:B:*` room'una hiçbir koşulda join olamaz; tenant B'ye broadcast edilen event tenant A socket'ine **hiç** ulaşmaz. `socket.rooms` server-side inspect.
3. **Role room:** Kitchen rolündeki kullanıcı `tenant:X:role:cashier` event'ini almaz.
4. **Reconnect token expire:** Connect → 30 dk geç → REST refresh → reconnect new token → ✓ (client davranışı simülasyonu).
5. **Event payload zod:** Malformed payload server-side reddedilir (emit wrapper) ve client-side log'lanır.
6. **Ack envelope:** ADR-006 §2 envelope shape (`{ ok: false, error: { code, message_key } }`).
7. **Cross-namespace:** Default namespace `/`'a connect denemesi reddedilir (§4.1 invariant).

Stack: Vitest + `socket.io-client` + supertest (HTTP server bootstrap).

---

### §13 — Açık sorular ve YAGNI rezervi

| # | Konu | Karar | Trigger |
|---|---|---|---|
| 1 | Redis adapter | Bu sprint dep eklenmez | §5.3 trigger 1 (>500 socket veya cluster) veya trigger 2 (Phase 5 multi-tenant) |
| 2 | Server-side persisted event log | Yok | Phase 4+ Redis trigger ile birlikte |
| 3 | Print Agent / KDS makine handshake | Bu ADR insan istemcileri için | Makine realtime ihtiyacı doğunca ADR-010 amendment veya ayrı ADR |
| 4 | Per-IP / per-user hard rate limit | Yok (soft monitor) | API gateway katmanına push (Phase 2 deploy ADR) |
| 5 | Resmi event isim listesi | İsim **konvansiyonu** + bridge schema kilitlendi | Liste Phase 3 KDS ADR + Phase 4 mobile ADR'de finalize |
| 6 | Reverse proxy WS timeout konfigürasyonu | Bu ADR'de yazılmaz | Phase 2 deploy ADR (forward-ref §7) |

**Açık soru olarak kullanıcıya sorulacak: yok.** Tüm kararlar bu ADR'de defansif default + gerekçeyle kapatıldı.

---

### §14 — Sonuçlar

- (+) Phase 3 KDS + Phase 4 mobil unblock (Görev 26 + 27 implementer brief ready).
- (+) ADR-006 §8 forward-ref kapatıldı (§6); error envelope shape REST + realtime arasında tutarlı.
- (+) Cross-tenant izolasyon room-tabanlı + handshake-otoriter; KVKK + multi-tenant garantisi yapısal.
- (+) Auth surface tek REST'te (ADR-002 §4 RTR); socket-level refresh path'i yok = drift riski sıfır.
- (+) YAGNI: Redis adapter dep eklenmedi, scale trigger §5.3'te yazılı.
- (−) Reconnect penceresinde missed event riski client-side refetch'e bırakıldı; sipariş/ödeme path'leri zaten REST + audit primary olduğu için kabul edilebilir.
- (−) Resmi event isim listesi Phase 3/4 ADR'lerine bırakıldı — bu ADR konvansiyon + schema bridge'i kilitler, isim drift'i Phase 3 başında dikkat.
- (−) Reverse proxy WS timeout konfigürasyonu Phase 2 deploy ADR'sine forward-ref — Sprint 7 deployable yok, kabul.

---

### §15 — Cross-references

- **ADR-002 §2** (token taşıma): Realtime `auth` payload Bearer-equivalent paterni.
- **ADR-002 §3** (access TTL 30 dk): Reconnect token expiry akışı buradan türer (§3.2).
- **ADR-002 §4** (RTR): Refresh path realtime'a sızdırılmaz — REST tek noktada (§3.2).
- **ADR-002 §6** (RBAC matrix): Role-room broadcast §4.2 buraya dayanır.
- **ADR-002 §9** (JWT payload): `verifyAccessToken()` claim'leri handshake'te kullanılır.
- **ADR-003 §6** (`tenant_id` zorunluluğu): Realtime room hiyerarşisi temel (§4.2).
- **ADR-003 §13** (KVKK retention): Telefon last-4 kuralı realtime payload'a uygulanır (§11.4).
- **ADR-006 §2** (envelope): Realtime ack envelope shape uyumlu (§6.2).
- **ADR-006 §5** (error code registry): Aynı kodlar realtime ack'lerde paylaşılır (§6.2).
- **ADR-006 §6** (stability guarantee): Realtime event ismi + payload schema'ya paralel uygulanır (§11.5).
- **ADR-006 §8 (forward-ref)**: **Bu ADR §6'da kapatıldı.**
- **ADR-009** (areas): Event ismi konvansiyonu (`areas.created` vb.) §11.1 listesinde forward-ref.
- **Charter Phase 2 madde 2**: "WebSocket altyapısı: per-tenant room, role-based subscription" — bu ADR §4 ile çözüldü.

### §16 — Implementer brief (Görev 26 + 27 input — bu ADR'nin kararlarının dosya sözleşmesi)

> **Not (architect → implementer):** Aşağıdakiler Görev 26 + 27 brief'i için "ne yazılacak" özeti — bu ADR yalnız karar metnini taşır, dosyaları **oluşturmaz**.

**Görev 26 — `apps/api/src/realtime/`:**

- `apps/api/src/realtime/server.ts` — `Server` instance bootstrap (§10 cors config, §4.1 `/realtime` namespace, §7 default heartbeat).
- `apps/api/src/realtime/handshake.ts` — Auth middleware (§3.1 + §3.3). `socket.data.user` set + tenant/role/user room join (§4.2).
- `apps/api/src/realtime/emit.ts` — Tek emit path wrapper helper (§4.2 + §11.3): `emitToTenant`, `emitToRole`, `emitToUser` — payload zod parse + structured emit. Direct `io.emit` ESLint kuralıyla yasak.
- `apps/api/src/realtime/errors.ts` — `connect_error` payload helper'ı (§6.1) ve `RealtimeAck<T>` discriminated union tipi (§6.2).

**Görev 27 — `packages/shared-types/src/realtime.ts`:**

- Event isim konvansiyonu (§11.1) literal union: `'orders.created' | 'orders.updated' | ...` (Phase 3/4 listesi forward-ref; MVP yalnız placeholder + bridge tipler).
- Payload base schema: `RealtimeEventBase` (§11.2 — `event_id`, `tenant_id`, `emitted_at`).
- `RealtimeAck<T>` zod schema (§6.2 — `{ ok: true, data } | { ok: false, error: { code, message_key, details? } }`).
- TypeScript event map tipi (`ServerToClientEvents`, `ClientToServerEvents`) — `Server<>`/`Socket<>` generic'lerine bağlanır.

Test stratejisi §12 — implementer DoD'a bağlı (Vitest + socket.io-client).

---

### Amendments

| Tarih | Amendment | Değişen bölümler | Gerekçe |
|---|---|---|---|
| 2026-06-28 | §11 — `orders.*` event formalizasyonu (ADR-025 K5 / İş Kalemi 3) | §11.1 isim listesi (orders.* dot-notation kilit), `realtime.ts` `ServerToClientEvents` + `RealtimeEventName` | orders router'ın HÂLİHAZIRDA yaydığı 4 colon-string event (`order:created` / `order:status_changed` / `order:cancelled` / `order:customer_assigned`) §11.1 `<domain>.<verbPast>` camelCase 2-segment konvansiyonunu ihlal ediyordu + `ServerToClientEvents`'te tipli değildi. Mobil "canlı ortak masa tahtası" (ADR-025 K5) bunları tüketecek → tipli zod payload + dot-notation formalize. Detay: §11.6 amendment metni. |
| 2026-07-01 | §11.6 — Masa/Bölge admin-CRUD realtime (`tables.changed` / `areas.changed`) | `realtime.ts` `ServerToClientEvents` + `RealtimeEventName` (2 yeni invalidate-only event), tables/areas router emit + `TablesRouterDeps`/`AreasRouterDeps` `io?`, web `TablesListPage` + mobil `RealtimeBridge` consumer | Admin masa/bölge CRUD (create/update/delete/assign-area/sync-tables) HİÇBİR realtime event yaymıyordu → masa tahtası diğer terminallerde manuel refresh'e kadar bayat kalıyordu (canlılık yalnız `orders.*`'tan türetiliyordu, admin-config değişikliği order event üretmez). §11.6 dot-notation konvansiyonuyla tutarlı 2 invalidate-only event. Detay: §11.6 amendment metni (2026-07-01). |

#### §11.6 — Amendment (2026-06-28) — orders.* event formalizasyonu (ADR-025 K5 / İş Kalemi 3)

**Bağlam.** `apps/api/src/routes/orders.ts` Phase 2'den beri 4 realtime event yayıyordu, ama **colon-string** isimle (`order:created`, `order:status_changed`, `order:cancelled`, `order:customer_assigned`) ve `Record<string, unknown>` payload'la — §11.1 konvansiyonu (`<domain>.<verbPast>` camelCase, 2-segment) + §11.3 (emit öncesi zod parse) DIŞINDA. ADR-025 K5 mobil garson "canlı ortak masa tahtası"nı bu event'lere demirledi → formalizasyon ön-koşul oldu. Bu amendment tasarımı **uygular**, yeni karar almaz.

**Karar.** 4 event §11.1'e formalize edilir:

| Eski (colon) | Yeni (dot-notation) | Payload (orders.ts emit'ine SADIK) |
|---|---|---|
| `order:created` | `orders.created` | `{ orderId, type (OrderType), takeawayStage (TakeawayStage), total_cents (int≥0) }` |
| `order:status_changed` | `orders.statusChanged` | `{ orderId, takeawayStage, paid (bool) }` |
| `order:cancelled` | `orders.cancelled` | `{ orderId }` |
| `order:customer_assigned` | `orders.customerAssigned` | `{ orderId, customerId (UUID \| null) }` |

- **Tipleme:** `packages/shared-types/src/realtime.ts`'e 4 zod schema + tip + `ServerToClientEvents` girişi + `RealtimeEventName` eklendi. `OrderType`/`TakeawayStage` enum'ları `order.js`'ten reuse (duplikasyon yok). orders.ts `emitTenant` helper'ı overload + emit öncesi zod parse (§11.3) yapacak şekilde tipli.
- **Önbilgi düzeltme (`customerId` nullable).** İlk taslak `orders.customerAssigned.customerId`'yi non-null UUID varsaymıştı; typecheck `PATCH /orders/:id/customer` body'sinin `customerId: string | null` (un-assign / dine_in müşteri kaldırma, `OrderAssignCustomerSchema.nullable()`) olduğunu yakaladı. Non-null schema un-assign'da emit-time zod parse'ı patlatır (500) idi → payload `customerId: z.string().uuid().nullable()` olarak SADIK düzeltildi.
- **Ulaşım (room).** Event'ler `tenant:{id}` room'una gider; ADR-010 §4.2 gereği **role:waiter dahil her socket** bu room'a join olur → mobil canlı tahta **ek room olmadan** tüketir. Yeni room/namespace eklenmedi.
- **Base meta (§11.2) drift notu.** §11.2 her payload'a `event_id`/`tenant_id`/`emitted_at` zorunlu kılıyor; ancak Phase 3'te implement edilen `kitchen.*` ve `caller.*` event'leri **base meta taşımıyor** (`KitchenOrderSentPayloadSchema`/`CallerStatusChangedPayloadSchema` saf domain alanları). orders.* bu **mevcut implementasyon paterniyle** hizalandı (base meta YOK) — kitchen.*/caller.*'dan sapmamak için. §11.2 base meta'nın tüm event'lere geriye dönük eklenmesi ayrı bir iş kalemidir (v5.1; UI-side `event_id` dedup §8.3 reconnect-refetch ile zaten karşılanıyor).
- **Tüketici.** `apps/web`/`apps/mobile` bu 4 event'i dinleyen consumer **yok** (yalnız `kitchen.*`/`caller.*` dinleniyor — grep doğrulandı); colon→dot rename consumer-side breaking değil.

**Cross-ref.** ADR-025 K5 (~9916), §11.1 (event isim konvansiyonu), §11.3 (iki-taraflı zod), §4.2 (room hiyerarşisi), §8.3 (idempotency reconnect-refetch). Kod: `packages/shared-types/src/realtime.ts` (4 schema + tip + map), `packages/shared-types/src/realtime.test.ts` (schema unit testleri), `apps/api/src/routes/orders.ts` (`emitTenant` tipli overload + 4 call site). Gate: implementer. Ödeme/ABAC/DB şemasına dokunulmadı (cerrahi).

#### §11.6 — Amendment (2026-07-01) — Masa/Bölge admin-CRUD realtime (`tables.changed` / `areas.changed`)

**Bağlam.** Admin masa/bölge CRUD işlemleri (create / update / delete / assign-area / sync-tables) şu ana kadar **hiçbir realtime event yaymıyordu**. Masa tahtasının canlılığı yalnız `orders.*` (§11.6 üstteki amendment) event'lerinden **dolaylı** türetiliyordu — admin-config değişikliği ise order event üretmez. Sonuç: bir terminalde masa/bölge oluşturulup silinince veya bölgesi değişince, diğer terminallerdeki tahta (web `TablesListPage` + mobil `RealtimeBridge`) **manuel refresh'e kadar bayat** kalıyordu. Bu, ADR-025 K5 canlı ortak tahta hedefinin admin-config tarafındaki boşluğuydu. Bu amendment tasarımı **uygular**, yeni ürün davranışı getirmez.

**Karar.** §11.6 dot-notation konvansiyonuyla tutarlı **2 yeni invalidate-only tenant-room event** eklenir:

| Event | Yayan router / tetikleyici | Payload (invalidate-only — client parse ETMEZ) |
|---|---|---|
| `tables.changed` | tables router: POST /tables (`created`), PATCH /tables/:id (`updated`), DELETE /tables/:id (`deleted`), PATCH /tables/:id/area (`area_assigned`) | `TablesChangedPayloadSchema = { action: 'created'\|'updated'\|'deleted'\|'area_assigned', tableId: uuid }` |
| `areas.changed` | areas router: POST /areas (`created`), PATCH /areas/:id (`updated`), DELETE /areas/:id (`deleted`), POST /areas/:id/sync-tables (`synced`) | `AreasChangedPayloadSchema = { action: 'created'\|'updated'\|'deleted'\|'synced', areaId: uuid }` |

- **Tipleme.** İki zod schema `packages/shared-types/src/realtime.ts`'e (`OrderCreatedPayloadSchema` yanına) + `ServerToClientEvents` girişi + `RealtimeEventName` union'ına eklenir. Emit kontratı (§11.3) minimal-de-olsa zod schema zorunlu kılar; payload yalnız "hangi kayıt değişti" bilgisini taşır, client **parse etmez, yalnız invalidate eder**.
- **Ulaşım (room).** `tenant:${tenantId}` — `orders.*` ile **aynı mevcut tenant room'u** (§4.2 gereği role:waiter dahil her socket join). Yeni room/namespace yok. Emit, her router'a eklenen lokal `emitTenant` wrapper'ıyla (orders.ts:230-277 paterni), `if (deps.io === undefined) return` test-stub guard'ıyla yapılır; `io?` `TablesRouterDeps`/`AreasRouterDeps`'e eklenir ve `app.ts` üzerinden threadlenir (orders/payments paterni).
- **Tüketici.** web `TablesListPage` (`useSocketEvent('tables.changed'|'areas.changed', invalidateTables)`) + mobil `RealtimeBridge`. Her iki event de **HEM `['tables']` HEM `['areas']`** query'sini invalidate eder — grid + bölge pill'leri tek bir tahtadır. `useTableRealtimeInvalidate` `['areas']`'i de invalidate edecek şekilde genişletilir.
- **RBAC / güvenlik.** Mutation'lar admin-only kalır (**değişmedi**); yayılan event tenant tahta-izleyici room'una gider (her rol tahtayı görür). Cross-tenant izolasyon: yalnız `tenant:${tenantId}` room. Yeni mutation yüzeyi yok, **şema/migration değişikliği yok, invalidate-only** (aynı veri, manuel refresh yerine canlı yenilenir — ürün davranışı değişmez).

**Reddedilen alternatifler.** (a) tables+areas için tek `tables.changed` — reddedildi (isim tuhaflığı: bölge değişikliği `tables.changed` yayar); (b) 8 ince-taneli tipli event — reddedildi (tahta yalnız invalidate ediyor, gereksiz yüzey); (c) manuel-refresh'te bırakmak — reddedildi (bu amendment'ı tetikleyen backlog kalemi).

**Cross-ref.** §11.6 (base — üstteki `orders.*` emit paterni), §11.1 (isim konvansiyonu), §11.3 (emit öncesi zod), §4.2 (tenant room hiyerarşisi), ADR-025 K5 / ADR-009 (masa/bölge domain). Kod: `packages/shared-types/src/realtime.ts` (2 schema + tip + map), `apps/api/src/routes/tables.ts` + `areas.ts` (`emitTenant` + call site'lar), `apps/api/src/app.ts` (`io?` threading), web `TablesListPage` + `useTableRealtimeInvalidate`, mobil `RealtimeBridge`. Gate: implementer. **Migration yok / invalidate-only / mutation'lar admin-only** — cerrahi.

#### §11.6 — Amendment 3 (2026-07-01) — Menü admin-CRUD realtime (`products.changed` / `categories.changed`)

**Bağlam.** Admin ürün/kategori CRUD işlemleri (create / update / delete / reorder) şu ana kadar **hiçbir realtime event yaymıyordu**. Katalog canlılığı yoktu: web sipariş ekranı (`OrderScreenPage` → `useProductsAdmin`/`useCategoriesAdmin`) yalnız refetch-on-focus ile, mobil menü (`useMenuProducts`/`useMenuCategories`, staleTime **5 dk**) ise 5 dakikaya kadar **bayat** kalıyordu. Bir terminalde ürün eklenip/silinince veya fiyat/kategori güncellenince, sipariş alan diğer terminaller güncel katalogu görmüyordu (Session 77 user-reported borç). Bu, masa/bölge (üstteki Amendment) ile **aynı gerekçe** — admin-config değişikliği tüm client'lara canlı yansımalı. Bu amendment mevcut invalidate-only tasarımı **menü domain'ine birebir yansıtır**, yeni ürün davranışı getirmez.

**Karar.** §11.6 dot-notation konvansiyonuyla, masa/bölge amendment'iyle **tutarlı** olarak **2 yeni invalidate-only tenant-room event** eklenir (birleşik `menu.changed` yerine ayrı ürün/kategori — tables/areas ayrımıyla tutarlı, reorder yalnız kategoriyi ilgilendirir):

| Event | Yayan router / tetikleyici | Payload (invalidate-only — client parse ETMEZ) |
|---|---|---|
| `products.changed` | products router: POST /products (`created`), PATCH /products/:id (`updated`), DELETE /products/:id (`deleted`) | `ProductsChangedPayloadSchema = { action: 'created'\|'updated'\|'deleted', productId: uuid }` |
| `categories.changed` | menu router: POST /menu/categories (`created`), PATCH /menu/categories/:id (`updated`), DELETE /menu/categories/:id (`deleted`), POST /menu/categories/:id/products/reorder (`products_reordered`) | `CategoriesChangedPayloadSchema = { action: 'created'\|'updated'\|'deleted'\|'products_reordered', categoryId: uuid }` |

- **Tipleme.** İki zod schema `packages/shared-types/src/realtime.ts`'e (`TablesChangedPayloadSchema`/`AreasChangedPayloadSchema` yanına) + `ServerToClientEvents` girişi + `RealtimeEventName` union'ına eklenir. Emit kontratı (§11.3) minimal-de-olsa zod schema zorunlu kılar; payload yalnız "hangi kayıt değişti" bilgisini taşır, client **parse etmez, yalnız invalidate eder**. Not: kategori silme cascade ile ürünleri de etkiler (web `useDeleteCategory` zaten hem `['categories']` hem `['products']` invalidate eder) — bu davranış consumer tarafında korunur.
- **Ulaşım (room).** `tenant:${tenantId}` — `orders.*`/`tables.*` ile **aynı mevcut tenant room'u** (§4.2 gereği role:waiter dahil her socket join). Yeni room/namespace yok. Emit, her router'a eklenen lokal `emitProductsChanged`/`emitCategoriesChanged` wrapper'ıyla (tables.ts `emitTablesChanged` paterni), `if (deps.io === undefined) return` test-stub guard'ıyla yapılır; `io?` `ProductsRouterDeps`/`MenuRouterDeps`'e eklenir ve `app.ts` üzerinden conditional-spread ile threadlenir (tables/areas paterni, app.ts:121/133).
- **Tüketici.** (1) web **OrderScreenPage**: `useSocketEvent('products.changed', …)` → `invalidateQueries(['products'])`, `useSocketEvent('categories.changed', …)` → `invalidateQueries(['categories'])` (admin menü sayfaları mutation-sonrası zaten kendi invalidate'ini yapar; realtime yalnız çapraz-terminal canlılığı ekler). (2) mobil **RealtimeBridge** (App.tsx): `socket.on('products.changed'|'categories.changed', invalidate)` ve `invalidate` fonksiyonu **`['menu','products']` + `['menu','categories']`** anahtarlarını da invalidate edecek şekilde genişletilir → 5 dk staleTime baypas edilip katalog anında tazelenir.
- **RBAC / güvenlik.** Mutation'lar admin-only kalır (**değişmedi**); yayılan event tenant room'una gider (sipariş alan her rol güncel katalogu görmeli). Cross-tenant izolasyon: yalnız `tenant:${tenantId}` room. Yeni mutation yüzeyi yok, **şema/migration değişikliği yok, invalidate-only** (aynı veri, manuel/focus-refetch yerine canlı yenilenir — ürün davranışı değişmez).

**Reddedilen alternatifler.** (a) ince-taneli tipli payload (fiyat/isim/availability delta) — reddedildi (katalog yalnız invalidate ediyor, gereksiz yüzey); (b) manuel/focus-refetch'te bırakmak — reddedildi (bu amendment'ı tetikleyen user-reported borç; mobil 5 dk staleTime baytlık pencere yaratıyor); (c) tek birleşik `menu.changed` event — reddedildi (products/categories ayrı tutulması tables/areas ayrımıyla tutarlı; kategori reorder ürün query'sini gereksiz invalidate etmez, consumer'lar seçici davranabilir).

**Cross-ref.** §11.6 (base — `orders.*` emit paterni), §11.6 Amendment (üstteki `tables.changed`/`areas.changed` — birebir ayna), §11.1 (isim konvansiyonu), §11.3 (emit öncesi zod), §4.2 (tenant room hiyerarşisi), ADR-025 K5. Kod: `packages/shared-types/src/realtime.ts` (2 schema + tip + map), `apps/api/src/routes/products.ts` + `menu.ts` (`emitProductsChanged`/`emitCategoriesChanged` + call site'lar), `apps/api/src/app.ts` (`io?` threading — products/menu satırlarına conditional spread), web `OrderScreenPage`, mobil `RealtimeBridge` (App.tsx). Gate: implementer. **Migration yok / invalidate-only / mutation'lar admin-only** — cerrahi.

#### §11.6 — Amendment 4 (2026-07-07, Session 85) — Kategori bulk-reorder (`categories.changed` action `reordered`)

**Bağlam.** Amendment 3 yalnız `products_reordered` (kategori-içi ürün sırası) event'i tanımladı; **kategorilerin kendi arası sırası** (`sort_order`) için ne reorder UI ne event vardı. Sonuç: tüm kategoriler `sort_order = 0` (DEFAULT) → `categories.findAll` `ORDER BY sort_order ASC` eşitlikte PG-tanımsız sıra döndürüyordu; kullanıcı (canlı kullanım, S85) sipariş-alma ekranında kategori sırasını **ayarlayamıyordu** ("son eklenen başta" şikâyeti). Altyapı yarı-hazırdı (`sort_order` kolonu + index + POST/PATCH `sortOrder` kabulü + audit); yalnız reorder UI + bulk endpoint eksikti. Ürün-reorder (`POST /menu/categories/:id/products/reorder` + `ReorderProductsModal`) paritesi.

**Karar.** (1) Yeni **`POST /menu/categories/reorder`** (admin-only, `CategoriesReorderRequestSchema = { categoryIds: uuid[].min(1).max(200) }`); dizi index'i yeni `sort_order`; tek transaction'da `categories.reorder` (tenant-scoped bulk, kategori top-level → category scope yok) + audit **`menu_category.reordered`** (`{ count }`, snapshot §7). (2) `categories.changed` `action` enum'una **`'reordered'`** eklenir; reorder tek kategori değil → **`categoryId` opsiyonel** (emit invalidate-only, alıcı web/mobil payload'ı okumadan tazeler — mevcut consumer'lar categoryId kullanmıyor, kırılmaz). (3) `categories.findAll` `sort_order ASC` sonrası **`name ASC` ikincil tiebreak** → client-sort yapmayan tüketiciler (mobil/ham-API) için deterministik (web `CategoryTabs`/`MenuDefinitionsPage` zaten `(sort_order, name)` client-sort ediyordu). (4) Web: `useReorderCategories` + `ReorderCategoriesModal` (↑/↓ butonlu, literal drag DEĞİL — `ReorderProductsModal` paritesi + dokunmatik) + `MenuDefinitionsPage` sol panel "Kategorileri Sırala" tetikleyici (≥2 kategori).

**Kapsam.** v3 paritesi / yarım-kalmış özelliğin tamamlanması. **Migration YOK** (`sort_order` kolonu 000_init'te mevcut). `security-reviewer` gerekmez (admin-only, auth/payment/PII yok); `db-migration-guard` gerekmez (şema değişmedi). Gate: hci + turkish-ux + i18n.

**Cross-ref.** Amendment 3 (üstteki — birebir ayna, `products_reordered` precedent'i), §11.3 (emit öncesi zod), §7 (audit snapshot). Kod: `packages/shared-types/src/{realtime,menu,audit}.ts`, `packages/shared-domain/src/audit/allowed-keys.ts`, `packages/db/src/repositories/categories.ts` (`reorder` + `findAll` tiebreak), `apps/api/src/routes/menu.ts` (`POST /categories/reorder`), test `apps/api/src/__tests__/realtime-emits.test.ts` (M8/M9), web `menu-categories/{api.ts, components/ReorderCategoriesModal.tsx}` + `MenuDefinitionsPage.tsx` + `i18n/locales/tr.json`. **Migration yok / invalidate-only / admin-only** — cerrahi.

<!-- ADR-010 Accepted (2026-04-28). Socket.IO realtime strategy — /realtime namespace, JWT auth payload handshake, per-tenant + role + user room hiyerarşisi, default heartbeat + reconnect, REST primary + realtime UI accelerator, ADR-006 §8 forward-ref kapatıldı. Görev 26 + 27 implementer brief §16'da. Redis adapter §5.3 phase trigger; bu sprint dep eklenmedi. -->

---

## ADR-010 Amendment — Realtime Emit Kontratı Tek-Path Enforcement + Şema Hizalama (§11.3 Hardening; Derin Denetim API-RT-01 / ORD-RT-01 / API-RT-04 / API-RT-05)

- **Durum**: Proposed
- **Tarih**: 2026-07-12
- **İlişki / Yerleşim**: ADR-010 §11.3 ("tek emit path" — `realtime/emit.ts` helper + zod parse + eslint `no-restricted-syntax`) **mekanizmasının doğrudan sertleştirilmesi.** Yeni domain / cross-service runtime kontratı YOK → **ADR-010 amendment** (yeni ADR değil; ADR-020 KDS-feature'a da değil — bu emit-MEKANİZMASI, KDS ürün-özelliği değil). ADR-004 Amd3/4/5 numaralandırma emsali: **yeni server/cross-service runtime kontratı getirmeyen → amendment.** Wire (soket üzerinde giden bayt) DEĞİŞMEZ — şema wire'a hizalanır → **non-breaking**, web/mobil redeploy tetiklemez, eski-APK kırılmaz (M10-A-01 aksine alan-adı değişmiyor).
- **Bağlı ADR'lar**: ADR-010 §11.1 (event isim konvansiyonu) · §11.2 (base meta) · §11.3 (tek emit path — bu amendment'in çekirdeği) · §11.6 Amd 1/3 (tables/areas/products/categories invalidate-only emit) · ADR-020 K6 (KDS realtime push — `kitchen.orderSent`/`itemStatusChanged` kaynağı) · ADR-025 K5 (mobil canlı ortak masa tahtası) · Derin denetim serisi 00-summary §2.2 (API-RT-01/ORD-RT-01/API-RT-04/API-RT-05) · Blok 8 dersi (emit fire-and-forget).

### Bağlam

ADR-010 §11.3 realtime emit için **üç savunma katmanı** öngördü: (1) tüm publish `realtime/emit.ts` helper'ından geçer (yayın öncesi zod parse → server-bug erken yakalanır + tenant-izolasyon room enforcement), (2) eslint direct-emit yasağı (bypass regresyonu kapısı), (3) tipli `ServerToClientEvents` event map (yanlış event-adı/payload derleme-zamanı). Derin denetim **üç katmanın da delik** olduğunu buldu; kök `orders.ts` KDS emit'lerinde toplanıyor.

**KODDA TESPİT — 4 raw-io emit site (helper bypass):** `orders.ts:596-607` (takeaway send), `:1010-1021` (dine_in send), `:1144-1155` (kalem-ekle send), `:1951-1958` (itemStatusChanged). Hepsi `deps.io.of('/realtime').to('tenant:{id}:role:kitchen').emit(...)` — `emit.ts` parse-path'ini ATLAR. *Brief düzeltmesi:* brief `:1954`'ü "temiz referans (doğru path)" sandı; KODDA TESPİT: o da raw-io bypass — payloadı şemayla uyuştuğu için "temiz görünür" ama transport yolu aynı deliktir. Gerçek temiz-path emsali: local `emitTenant(...)` (`orders.ts:531/796/1029/1162` — tenant-room + zod parse) ve `emitTablesChanged(...)` (`orders.ts:294` — `emit.ts` `emitToTenant`'e delege eder).

**İki şema-tel drift (`kitchen.orderSent`):**
1. **`qty` vs `quantity`:** `KitchenOrderSentItemSchema` (`shared-types/src/realtime.ts:129`) `qty` bekler; 3 emit site (`orders.ts:605/1019/1153`) `quantity` yayınlar. KODDA TESPİT: `quantity` **tüm ekosistemin runtime gerçeği** — DB `order_items.quantity`, web KDS kartı (`KdsOrderCard.tsx:203` `item.quantity`), mobil (`apps/mobile/src/api/schemas.ts:150`), tüm web+mobil cart'lar. Şema **TEK aykırı**.
2. **`tableId` zorunlu-nullable vs absent:** şema `tableId: uuid().nullable()` (`:135`) = anahtar ZORUNLU (present-but-nullable; `.optional()` DEĞİL); 3 site tableId'yi payload'a HİÇ koymuyor → parse-path'ten geçse `.parse()` **THROW** (undefined ≠ null).

**Neden BUGÜN çökmüyor (latent):** emit-side parse-path atlanıyor (raw io) + receive-side web KDS **invalidate-only** (`useKitchenRealtime.ts:30` — `useSocketEvent('kitchen.orderSent', () => …)` payload argümanı YOK, yalnız `KDS_ORDERS_KEY` invalidate → kart `quantity`'yi REST refetch'ten okur). Yani `kitchen.orderSent` payload'ını bugün **kimse parse/oku­muyor** → drift sessiz. AMA parse-path'e alınırsa `emit.ts:35` `.parse()` THROW **sipariş-create request path'inde** patlar (emit'ler `res.json` ÖNCESİNDE; `catch → next(err)` → **500**). Veri bütünlüğü riski: mutfağa DB-gönderim başarılı, sonra emit throw → sipariş-create 500.

**eslint (API-RT-04) — brief düzeltmesi "yok" değil "porous":** Kural VAR (`eslint.config.js:122-146`) ama AST selector'ları dar: `X.of(ns).emit()` (`:134`), `io.emit()` (`:138`), `socket.emit()` (`:142`). 4 site + local `emitTenant` (`:283-285`) `.of(ns).to(room).emit()` **zinciri** kullanıyor → `.emit()`'in `callee.object`'i `.to()` çağrısı (of değil) → selector **KAÇIRIR**. Guard porous. Envanter (`apps/api/src`, testler hariç): raw `.emit()` YALNIZ `emit.ts` (blessed, eslint-ignored) + `orders.ts`'in **5 site**'inde (local emitTenant `:283-285` + 4 kitchen); diğer router'lar (tables/areas/products/menu/caller) zaten helper kullanıyor.

**Tipsiz io (API-RT-05):** `ServerToClientEvents` tipi shared-types'ta VAR (`realtime.ts:257`) ama `server.ts` Socket.IO `Server` generic'i bağlanmamış → `.emit(event, payload)` derleme-zamanı tip-check YOK; yanlış event-adı/payload compile'da yakalanmıyor.

### Karar (K1–K7; hepsi Proposed)

**K1 — Şema `qty`→`quantity` (kod+KDS+mobil'e hizala; wire DEĞİŞMEZ).** `KitchenOrderSentItemSchema.qty` → `quantity` (`shared-types/src/realtime.ts:129`). **Kanıt-belirlenimli** yön: `quantity` her yerde runtime gerçeği; şema tek aykırı. Bu **wire'ı DEĞİŞTİRMEZ** (wire zaten `quantity` yayınlıyor) → non-breaking; web/mobil zaten `quantity` bekliyor. Bu nokta **İlhan-kararı GEREKTİRMEZ** — yön kanıtla sabit (aşağıda "İlhan" notu).

**K2 — Şema `tableId` opsiyonel.** `KitchenOrderSentPayloadSchema.tableId` → `z.string().uuid().nullable().optional()` (present-null, present-uuid VEYA absent kabul). Gerekçe: emit-side tableId göndermiyor + receive invalidate-only (kimse okumuyor) → §11.3 "şema gerçeğe uyar". Wire'a tableId EKLEMEK reddedildi (aşağı, gold-plate). Additive-safe → v5.1'de dine_in KDS masa-no göstermek istenirse eklenebilir.

**K3 — Role-scoped emit helper (4 kitchen site → tek-path).** Kitchen emit'leri `tenant:{id}:role:kitchen` room hedefliyor; mevcut local `emitTenant` tenant-room-only (bu yüzden raw yazılmışlar). `emit.ts` `emitToRole` (`:47`) ZATEN var. Uygulama: `orders.ts`'e local `emitKitchen(tenantId, event, payload)` overload-wrapper ekle (`emitTablesChanged`:294 emsali — `emit.ts` `emitToRole`'e delege; `kitchen.orderSent` + `kitchen.itemStatusChanged` iki event). 4 raw-io bloğu (`596-607/1010-1021/1144-1155/1951-1958`) → `emitKitchen(...)` çağrısı; payload `quantity` (zaten öyle), tableId eklenmez (K2).

**K4 — Emit fire-and-forget: parse FAIL'de DROP+LOG, THROW YOK (Blok 8; öncelik #2 veri bütünlüğü).** `emit.ts` `emitToRoom` (`:35`) `.parse()` → `safeParse` + fail'de structured `warn`-log (event adı + zod issue; payload PII taşımaz) + **drop**; ayrıca emit gövdesi `try/catch` ile sarılı (Socket.IO `.emit()` de throw edebilir). Böylece hiçbir emit-hatası request path'ine sızmaz — **sipariş-create asla emit yüzünden 500 olmaz**. Tüm helper'ları kapsar (`emitToTenant/Role/User/Socket` + `emitIncomingCall`/`emitCallStatusChanged`). NOT: prod **resilient** (drop), CI **strict** (K7 testi safeParse başarı assert eder → drift CI'da düşer, prod'da değil).

**K5 — eslint selector genişlet (porous → kapalı).** `eslint.config.js:132-145` dar 3-selector yerine `apps/api/src/**` (ignore: `emit.ts` + `__tests__`) içinde **HERHANGİ** `.emit()` çağrısını yasakla — tek selector `CallExpression[callee.property.name='emit']`. Bu `.of().to().emit()` + `.of().emit()` + `io.emit()` + `socket.emit()` tüm varyantları tek kuralda yakalar. Etkileşim K3: broad selector local `emitTenant` (`:283-285`) raw emit'ini de flag eder → o da `emit.ts` `emitToTenant`'e delege edilmeli (`emitTablesChanged`:294 zaten bu deseni gösteriyor; overload'lar korunur, gövde şema-seçip `emitToTenant(...)` çağırır). Sonuç: apps/api'de raw `.emit()` YALNIZ `emit.ts`'te kalır. implementer `pnpm lint` ile doğrular.

**K6 — Server generic tiplemesi (API-RT-05).** `server.ts` Socket.IO `Server` → `Server<ClientToServerEvents, ServerToClientEvents>` (InterServer/SocketData default). Böylece emit'te event-adı + payload derleme-zamanı `ServerToClientEvents`'e karşı tip-check edilir. Düşük-maliyet/yüksek-değer, MVP-uygun. Merkezî `event→schema` registry + full generic `emit<E>()` refactor **reddedildi** (aşağı, MVP gold-plate).

**K7 — Kontrat testleri (parse-path enforcement; ORD-RT-01/API-RT-01 yeşil).** Not: brief'in "emit-findings.test.ts (audit/05)" harness'ı repo'da **commit'li DEĞİL** (mevcut yalnız `shared-types/src/realtime.test.ts`). qa-engineer üretir: (a) integration — 3 `kitchen.orderSent` akışı (takeaway create / dine_in send / kalem-ekle) emit'i yakala, `KitchenOrderSentPayloadSchema.safeParse(payload).success === true` assert (K1+K2 sonrası geçer); (b) `itemStatusChanged` safeParse; (c) unit — `emit.ts` helper'a bozuk payload → **THROW ETMEZ**, `warn`-log + drop (K4); (d) eslint regression — raw `.of().to().emit()` eklenince `pnpm lint` FAIL (K5).

### Değerlendirilen alternatifler (reddedilenler)

- **Kod→`qty` (tüm `quantity`'leri `qty` yap, şemaya hizala):** REDDEDİLDİ — `quantity` onlarca yerde (DB kolonu + web/mobil cart + KDS kartı dahil); massive + riskli refactor. Şema tek aykırı → onu düzeltmek cerrahi.
- **`tableId`'yi wire'a EKLE (3 site table_id fetch + gönder):** REDDEDİLDİ (şimdilik) — gold-plate; receive invalidate-only, payload'ı kimse okumuyor; KDS zaten REST refetch'liyor. Additive-safe → v5.1 backlog (dine_in KDS masa-no).
- **Parse FAIL'de THROW (mevcut `.parse()` davranışı):** REDDEDİLDİ — emit'ler request path'inde (`res.json` öncesi); throw → sipariş-create **500** = veri bütünlüğü/UX defect (öncelik #2/#3). Fire-and-forget zorunlu; drift'i CI testi yakalar (prod değil).
- **eslint'i genişletmeden yalnız 4 site'ı elle düzelt:** REDDEDİLDİ — §11.3 3.katmanın amacı "bypass **tekrar** sızmasın"; porous selector kanıtı gösterdi ki guard kapatılmazsa regresyon kaçınılmaz.
- **Merkezî `event→schema` registry + full generic `emit<E>()`:** REDDEDİLDİ (MVP) — tüm emit-site refactoru; K3 (local overload-wrapper delegasyonu) + K6 (Server generic) zaten drift'i compile+runtime yakalar. Registry v5.1 konsolidasyon.
- **Yeni top-level ADR (ADR-035):** REDDEDİLDİ — yeni domain/runtime-kontratı yok; §11.3 mekanizma sertleştirmesi → izlenebilirlik realtime-strateji altında kalmalı (ADR-004 Amd emsali).

### Sonuçlar

- (+) Emit **tek-path bütünleşir**: 5 raw-io site (4 kitchen + local emitTenant) `emit.ts` helper + zod parse-path'e girer; şema-tel drift kapanır (`qty`→`quantity`, `tableId`).
- (+) **NON-BREAKING**: şema wire'a hizalanır (wire değişmez) → web/mobil deploy koordinasyonu GEREKMEZ, eski-APK etkisi YOK (M10-A-01 aksine alan-adı sabit). **API-only deploy** (shared-types dist build ŞART).
- (+) **Fire-and-forget**: emit-hatası sipariş-create'i asla 500 yapmaz (veri bütünlüğü); CI testi drift'i yakalar (prod resilient / CI strict).
- (+) eslint porous-gap kapanır → bypass regresyonu derleme-zamanı; Server generic → yanlış event/payload derleme-zamanı.
- (−) `emit.ts` `.parse()` → `safeParse`+`try/catch`: server-bug artık sessiz drop+`warn`-log (fail-fast disiplini K7 testine taşınır); **observability**: warn-log emit-drop'u izlemeli (aksi halde sessiz kaybolan event'ler görünmez).
- (−) K5 broad selector meşru api-içi `EventEmitter.emit()`'i de yasaklayabilir → implementer `pnpm lint` ile doğrular (envanter: beklenen yok).
- (−) Küçük ama çok-dosya yüzeyi: `shared-types/realtime.ts` + `emit.ts` + `orders.ts` (emitKitchen + emitTenant delegasyon + 4 site) + `server.ts` + `eslint.config.js` + testler (cerrahi whitelist).

### Definition of Done (implementer — bu Amendment Accepted olduktan SONRA)

- [ ] `packages/shared-types/src/realtime.ts`: `:129` `qty`→`quantity` (`KitchenOrderSentItemSchema`); `:135` `tableId` → `z.string().uuid().nullable().optional()` (K1/K2); tip türet; `realtime.test.ts` güncelle.
- [ ] `apps/api/src/realtime/emit.ts`: `emitToRoom` (`:35`) `.parse()` → `safeParse` + fail `warn`-log(event+issue, PII-siz) + drop; emit gövdesi `try/catch` (fire-and-forget K4); tüm helper kapsanır. `emitToRole` (`:47`) zaten mevcut (K3).
- [ ] `apps/api/src/routes/orders.ts`: (a) local `emitKitchen(tenantId, event, payload)` overload-wrapper (`emitTablesChanged`:294 deseni; `kitchen.orderSent`+`kitchen.itemStatusChanged` → `emitToRole(...,'kitchen',...)`); (b) 4 raw-io blok (`596-607/1010-1021/1144-1155/1951-1958`) → `emitKitchen(...)`, payload `quantity` (zaten), tableId eklenmez; (c) local `emitTenant` gövdesi (`:274-285`) raw `.of().to().emit()` → `emitToTenant(...)` delegasyonu (overload'lar korunur; K5 uyumu).
- [ ] `apps/api/src/realtime/server.ts`: `Server` → `Server<ClientToServerEvents, ServerToClientEvents>` (K6); import shared-types'tan.
- [ ] `eslint.config.js:132-145`: dar 3-selector → tek `CallExpression[callee.property.name='emit']` (ignore `emit.ts`+`__tests__`); `pnpm lint` yeşil doğrula (apps/api'de raw `.emit()` yalnız emit.ts).
- [ ] qa-engineer (K7): (a) 3 `kitchen.orderSent` akışı `safeParse.success===true`; (b) `itemStatusChanged` safeParse; (c) emit-drop-no-throw unit; (d) eslint regression. ORD-RT-01/API-RT-01 KIRMIZI→YEŞİL.
- [ ] Deploy: **API-only** (`apps/api` + `shared-types` dist build ŞART — prod `git push prod` + PM2 reload); **wire DEĞİŞMEZ** → web/mobil redeploy TETİKLENMEZ; **MIGRATION YOK**.
- [ ] i18n gate UYGULANMAZ (kullanıcıya görünen metin yok — emit payload + server log); integer kuruş N/A; `any` yok; strict geçer; cerrahi (yalnız whitelist).

<!-- ADR-010 Amendment PROPOSED (2026-07-12) — REALTIME EMIT KONTRATI TEK-PATH ENFORCEMENT + ŞEMA HİZALAMA (§11.3 hardening; derin denetim API-RT-01/ORD-RT-01/API-RT-04/API-RT-05). Yerleşim: ADR-010 §11.3 mekanizma sertleştirmesi → amendment (yeni ADR/ADR-020 değil; ADR-004 Amd emsali yeni-runtime-kontrat-yok→amendment). WIRE DEĞİŞMEZ (şema wire'a hizalanır)→non-breaking, web/mobil redeploy yok, eski-APK kırılmaz (M10-A-01 aksine alan-adı sabit). BAĞLAM: §11.3 3-savunma-katmanı(helper-parse/eslint/tipli-map) 3'ü de delik. KODDA TESPİT 4 raw-io kitchen emit(orders.ts:596-607 takeaway/1010-1021 dine_in/1144-1155 kalem-ekle/1951-1958 itemStatusChanged) = deps.io.of('/realtime').to('tenant:{id}:role:kitchen').emit(...) emit.ts parse-path ATLAR; brief-düzeltme :1954 'temiz referans' DEĞİL(o da raw-io, payload şemayla uyuştuğu için temiz-görünür); gerçek temiz-path emitTenant(531/796/1029/1162)+emitTablesChanged(294 emitToTenant'e delege). 2 şema-tel drift kitchen.orderSent: (1) qty(shared-types realtime.ts:129 KitchenOrderSentItemSchema) vs quantity(orders.ts:605/1019/1153 yayınlar) — KODDA quantity runtime-gerçek her yerde(DB order_items.quantity/web KdsOrderCard.tsx:203/mobil schemas.ts:150/tüm cart), şema TEK aykırı; (2) tableId şema uuid().nullable()(:135 anahtar-zorunlu, .optional değil) vs 3 site HİÇ göndermiyor→parse-path'te .parse() THROW. Latent-çünkü emit-side raw(parse atlanır)+receive web KDS invalidate-only(useKitchenRealtime.ts:30 payload-arg YOK); AMA parse-path'e alınınca .parse()(emit.ts:35 THROW) sipariş-create request-path'inde(res.json öncesi,catch→next→500) patlar=veri-bütünlüğü riski. eslint API-RT-04 brief-düzeltme 'yok' DEĞİL 'porous': kural VAR(eslint.config.js:122-146) ama selector dar[of.emit/io.emit/socket.emit], 4site+local-emitTenant(:283-285) .of().to().emit() ZİNCİRİ→.emit callee.object=.to çağrısı(of değil)→KAÇIRIR; envanter apps/api raw-.emit YALNIZ emit.ts(blessed)+orders.ts 5-site. API-RT-05 ServerToClientEvents tipi VAR(realtime.ts:257) ama server.ts Server generic bağlanmamış. KARARLAR: K1 qty→quantity(realtime.ts:129) kanıt-belirlenimli+wire DEĞİŞMEZ+İLHAN-KARARI GEREKMEZ. K2 tableId→nullable().optional()(:135) emit göndermiyor+invalidate-only; wire'a-ekle RED(gold-plate,v5.1). K3 local emitKitchen overload-wrapper(emitTablesChanged:294 deseni→emitToRole 'kitchen') 4 raw→emitKitchen, payload quantity, tableId eklenmez. K4 fire-and-forget(Blok8/öncelik#2): emit.ts emitToRoom(:35) .parse()→safeParse+warn-log+drop + try/catch tüm-gövde; emit-hata request-path'e SIZMAZ, sipariş-create emit-yüzünden 500 OLMAZ; prod-resilient/CI-strict(K7 safeParse-başarı assert→drift CI'da düşer). K5 eslint tek-selector CallExpression[callee.property.name='emit'](apps/api/src ignore emit.ts+__tests__)=tüm varyant yakalar; etkileşim: local emitTenant(:283-285) da flag→emitToTenant'e delege(overload korunur). K6 server.ts Server→Server<ClientToServerEvents,ServerToClientEvents> compile-tip-check; merkezî registry+generic emit<E>() RED(MVP gold-plate). K7 testler(emit-findings harness repo'da YOK, mevcut realtime.test.ts): (a)3 orderSent akış safeParse.success===true (b)itemStatusChanged (c)emit-drop-no-throw unit (d)eslint-regression; ORD-RT-01/API-RT-01 kırmızı→yeşil. ALTERNATİF RED: kod→qty(massive refactor)/tableId-wire-ekle(gold-plate v5.1)/parse-THROW(sipariş-500)/eslint-genişletmeden-4site(regresyon)/merkezî-registry(MVP)/yeni-ADR(runtime-kontrat-yok). SONUÇ(−): emit.ts safeParse→sessiz-drop(observability warn-log izle)+K5-broad-selector meşru-EventEmitter.emit flag-riski(lint-doğrula)+çok-dosya(shared-types/emit.ts/orders.ts/server.ts/eslint/test cerrahi). DoD: realtime.ts qty→quantity+tableId-optional · emit.ts safeParse+try/catch · orders.ts emitKitchen+4site+emitTenant-delegasyon · server.ts Server-generic · eslint tek-selector+pnpm-lint · qa K7(a-d) · deploy API-only(shared-types dist build, wire-değişmez→web/mobil-redeploy-YOK, MIGRATION-YOK) · i18n-gate-YOK(metin-yok). Kod-doğrulandı: shared-types/realtime.ts(129 qty/135 tableId nullable/257 ServerToClientEvents/261 kitchen map) · emit.ts(35 .parse throw/39 emitToTenant/47 emitToRole) · orders.ts(239-286 local emitTenant raw 282-285/294 emitTablesChanged delege/596-607/1010-1021/1144-1155/1951-1958 kitchen raw/531,796,1029,1162 temiz emitTenant) · useKitchenRealtime.ts:30 invalidate-only · KdsOrderCard.tsx:203 item.quantity · mobil schemas.ts:150 quantity · eslint.config.js 122-146 kural-VAR selector-dar 134/138/142. İLHAN-KARARI: yön kanıtla sabit(quantity kazanır)→bloklayıcı karar YOK; tek opsiyonel yargı tableId keep-optional(K2 default) vs v5.1-wire-ekle. -->

---

**ADR-010 Amendment (2026-12-23, denetim N-20) — Yetki değişince canlı bağlantı**

- **K1:** Rol değişikliği, şifre değişikliği/sıfırlama ve kullanıcı silme, o kullanıcının açık `/realtime` bağlantılarını keser; kesmeden önce verilmiş belirteç yeniden bağlanamaz (`realtime/session-cutoff.ts`, bellekte; API yeniden başlarsa sınır belirtecin kendi süresidir). REST tarafında erişim belirtecinin 30 dakikalık penceresi (ADR-002 §3) aynen kabul edilir.
- **K2:** İstemci, sunucu kestiğinde (`io server disconnect`) ya da belirteç reddedildiğinde (`AUTH_TOKEN_INVALID`) belirteci yeniler ve bağlanır; yenileme 401/403 alırsa eski belirteçle denemez; el sıkışma her denemede güncel belirteci gönderir. Eskiden süresi dolmuş belirteçle sonsuza dek deneniyordu: uzun açık kalan ekran canlı bildirim alamıyordu.
- **K3:** Süresi dolan bağlantı sunucudan **zorla kesilmez**: K2'yi bilmeyen eski mobil sürümler sessizce bağlantısız kalırdı. §3.2'deki "exp-60s kala yeniden bağlan" uygulanmadı.