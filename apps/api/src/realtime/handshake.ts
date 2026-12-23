import { randomUUID } from 'node:crypto';
import { logger } from '../logger.js';
import type { Server, Socket } from 'socket.io';
import {
  type ClientToServerEvents,
  type IncomingCallEvent,
  type ServerToClientEvents,
  SystemHelloPayloadSchema,
  type UserRole,
} from '@restoran-pos/shared-types';
import { verifyAccessToken } from '../auth/jwt.js';
import { emitIncomingCall, emitToSocket } from './emit.js';
import { REALTIME_ERROR_CODES, RealtimeConnectError } from './errors.js';
import { isIssuedBeforeCut } from './session-cutoff.js';

declare module 'socket.io' {
  interface SocketData {
    user: {
      userId: string;
      tenantId: string;
      role: UserRole;
    };
  }
}

export interface ConnectionCounters {
  perUser: Map<string, number>;
  perTenant: Map<string, number>;
}

export interface HandshakeDeps {
  accessSecret: string;
  perUserLimit: number;
  perTenantLimit: number;
  counters: ConnectionCounters;
}

const VALID_ROLES: readonly UserRole[] = [
  'admin',
  'cashier',
  'waiter',
  'kitchen',
];

/**
 * Socket.IO namespace handshake middleware (ADR-010 §3.1 + §3.3 + §9).
 *
 * 1. Token zorunlu (`socket.handshake.auth.token`).
 * 2. JWT verify (access secret) + tenant/role claim doğrulama.
 * 3. Connection limit check (per-user + per-tenant). ADR-010 §9.
 *
 * Tüm reject path'leri `RealtimeConnectError` ile `connect_error` event'ine
 * map edilir. Mesajlar i18n-key — Türkçe metin yok.
 */
export function createHandshakeMiddleware(deps: HandshakeDeps) {
  return (
    socket: Socket<ClientToServerEvents, ServerToClientEvents>,
    next: (err?: Error) => void,
  ): void => {
    const auth = socket.handshake.auth as { token?: unknown } | undefined;
    const token = auth?.token;
    if (typeof token !== 'string' || token.length === 0) {
      next(
        new RealtimeConnectError(
          'AUTH_TOKEN_MISSING',
          REALTIME_ERROR_CODES.AUTH_TOKEN_MISSING,
        ),
      );
      return;
    }

    // REST ile aynı sıkı doğrulama (security PR-5d): verifyAccessToken HS256
    // algoritma pin + audience + issuer + type:'access' kontrolü yapar + claim
    // shape (sub/tenant_id/role/jti) doğrular. Inline jwt.verify bunları
    // kontrol etmiyordu → refresh token bir realtime oturumu için kabul
    // edilebilirdi (ADR-002 §3 + ADR-010 §3.3). Tek doğrulayıcı = REST paritesi.
    let payload: ReturnType<typeof verifyAccessToken>;
    try {
      payload = verifyAccessToken(token, deps.accessSecret);
    } catch {
      next(
        new RealtimeConnectError(
          'AUTH_TOKEN_INVALID',
          REALTIME_ERROR_CODES.AUTH_TOKEN_INVALID,
        ),
      );
      return;
    }

    // Yetki değişti / şifre sıfırlandı → kesilmeden önceki belirteç geçmez.
    if (isIssuedBeforeCut(payload.sub, payload.iat)) {
      next(
        new RealtimeConnectError(
          'AUTH_TOKEN_INVALID',
          REALTIME_ERROR_CODES.AUTH_TOKEN_INVALID,
        ),
      );
      return;
    }

    // role JWT'de string; UserRole enum'una daralt (geçersiz → reject).
    if (!VALID_ROLES.includes(payload.role as UserRole)) {
      next(
        new RealtimeConnectError(
          'AUTH_TOKEN_INVALID',
          REALTIME_ERROR_CODES.AUTH_TOKEN_INVALID,
        ),
      );
      return;
    }
    const role: UserRole = payload.role as UserRole;

    // ATOMIC check + increment (security review A2 — TOCTOU race fix).
    // Node single-thread event loop'ta middleware sync; check ve increment
    // arasında microtask/IO yok → concurrent handshake'ler sıralı işlenir,
    // race yok. attachConnectionHandlers'da increment YAPILMAZ; yalnız
    // disconnect handler decrement eder.
    const userCount = deps.counters.perUser.get(payload.sub) ?? 0;
    if (userCount >= deps.perUserLimit) {
      next(
        new RealtimeConnectError(
          'CONN_LIMIT_USER',
          REALTIME_ERROR_CODES.CONN_LIMIT_USER,
        ),
      );
      return;
    }

    const tenantCount = deps.counters.perTenant.get(payload.tenant_id) ?? 0;
    if (tenantCount >= deps.perTenantLimit) {
      next(
        new RealtimeConnectError(
          'CONN_LIMIT_TENANT',
          REALTIME_ERROR_CODES.CONN_LIMIT_TENANT,
        ),
      );
      return;
    }

    deps.counters.perUser.set(payload.sub, userCount + 1);
    deps.counters.perTenant.set(payload.tenant_id, tenantCount + 1);

    socket.data.user = {
      userId: payload.sub,
      tenantId: payload.tenant_id,
      role,
    };
    next();
  };
}

/**
 * ADR-016 §11 — caller-station room auto-join lookup.
 * `attachConnectionHandlers` opsiyonel olarak alır; null dönerse join atlanır.
 * DB-agnostic kalmak için fonksiyon pointer (realtime katmanı db import etmez).
 */
export type CallerStationLookup = (
  tenantId: string,
) => Promise<string | null>;

/**
 * ADR-016 §11 (S104) — istasyon yeniden bağlanınca kaçırılan popup telafisi:
 * son cevapsız çağrıyı döndürür (yoksa null). DB-agnostik pointer (realtime
 * katmanı db import etmez; app.ts wiring'i db'yi bağlar).
 */
export type PendingCallReplay = (
  tenantId: string,
) => Promise<IncomingCallEvent | null>;

export interface AttachConnectionHandlersDeps {
  callerStationLookup?: CallerStationLookup;
  pendingCallReplay?: PendingCallReplay;
}

/**
 * Connection-level handler (ADR-010 §4.2 + §8 + §11).
 *
 * - Connection counters increment (handshake limit kontrolü için).
 * - 3 oda join: `tenant:{id}`, `tenant:{id}:role:{role}`, `user:{id}`.
 * - ADR-016 §11 — eğer user.id === settings.caller_id_station_user_id ise
 *   ve rol admin/cashier ise `tenant:{id}:caller-station:{userId}` room'a join.
 * - `system.hello` event emit (handshake sonrası tek atışlık greeting).
 * - `system.ping` ack pattern (explicit ack test'leri için).
 * - `disconnect` counter decrement.
 */
export function attachConnectionHandlers(
  io: Server<ClientToServerEvents, ServerToClientEvents>,
  counters: ConnectionCounters,
  deps: AttachConnectionHandlersDeps = {},
): void {
  io.of('/realtime').on('connection', (socket) => {
    const { userId, tenantId, role } = socket.data.user;

    // Counter increment middleware'de atomik yapıldı (security A2 fix);
    // burada YAPILMAZ. Yalnız disconnect handler decrement eder.

    const rooms = [
      `tenant:${tenantId}`,
      `tenant:${tenantId}:role:${role}`,
      `user:${userId}`,
    ];
    void socket.join(rooms);

    // ADR-016 §11 — caller-station room. Lookup başarısızlığı bağlantıyı
    // bozmamalı (caller-id opsiyonel feature); hata logger'a gider, socket
    // çalışmaya devam eder.
    // Yalnız yönetici/kasiyer: istasyon kullanıcısının rolü sonradan mutfağa
    // çevrilirse müşteri telefonu oraya gitmez (`/caller-id/logs` ile aynı kural).
    if (deps.callerStationLookup !== undefined && (role === 'admin' || role === 'cashier')) {
      const lookup = deps.callerStationLookup;
      void lookup(tenantId)
        .then(async (stationUserId) => {
          if (stationUserId === null || stationUserId !== userId) return;
          await socket.join(`tenant:${tenantId}:caller-station:${userId}`);
          // ADR-016 §11 (S104) — YENİDEN BAĞLANMA TELAFİSİ: bu socket kopukken
          // gelen `caller.incoming` emit'i kaybolmuş olabilir. Son cevapsız
          // çağrıyı caller-station room'una tekrar emit et (mevcut
          // `emitIncomingCall` yolu). İstasyon tek-kiosk; çok-sekmede diğer
          // sekme de alır ama istemci `status='ringing'` + per-callLogId
          // bastırma ile görülmüş çağrıyı dışlar → çift-popup olmaz.
          if (deps.pendingCallReplay !== undefined) {
            const pending = await deps.pendingCallReplay(tenantId);
            if (pending !== null) {
              emitIncomingCall(io, tenantId, userId, pending);
            }
          }
        })
        .catch((err: unknown) => {
          // Bağlantı sürer; ama bu ekrana çağrı düşmeyecek — iz bırakmadan
          // geçilirse "telefon çaldı, ekrana gelmedi" açıklanamaz (denetim N-122).
          logger.error({ err, tenantId, userId }, 'realtime.caller_station.join_failed');
        });
    }

    // emitToSocket helper üzerinden zod parse zorunlu (security A1 fix).
    // Direct `socket.emit` ESLint kuralıyla yasak; tüm publish helper'dan.
    emitToSocket(socket, SystemHelloPayloadSchema, 'system.hello', {
      event_id: randomUUID(),
      tenant_id: tenantId,
      emitted_at: new Date().toISOString(),
      user_id: userId,
      role,
      rooms,
    });

    socket.on('system.ping', (cb) => {
      cb({
        ok: true,
        data: { pong: true, server_time: new Date().toISOString() },
      });
    });

    socket.on('disconnect', () => {
      release(counters.perUser, userId);
      release(counters.perTenant, tenantId);
    });
  });
}

/** Bir bağlantıyı düşer; sayı sıfıra inince anahtar da silinir (denetim N-238). */
function release(counter: Map<string, number>, key: string): void {
  const left = (counter.get(key) ?? 1) - 1;
  if (left > 0) counter.set(key, left);
  else counter.delete(key);
}
