import { io, type Socket } from 'socket.io-client';
import { useEffect, useRef, useState } from 'react';
import { useAuthStore } from '../store/auth';
import { isSessionEnded, refreshAccessToken } from './api';
import { env } from './env';

/**
 * Socket.IO singleton — ADR-010 §11.3 + ADR-011 §4.
 * Direct `socket.emit` outside this module is forbidden; use `useSocketEvent`
 * for subscriptions and (future) `emitWithAck` helper for mutations.
 */
let socket: Socket | null = null;

/**
 * Caller ID canlı bulgu (2026-09-02) — Masalar ekranı saatlerce açık+odakta
 * ama etkileşimsiz kalınca (sipariş gelmiyor, sekme değişmiyor) soket
 * `reconnectionAttempts: Infinity`e rağmen sessizce ölü kalabiliyor: uzun
 * boşta kalan sekmelerde tarayıcı zamanlayıcıları (`setTimeout`/`setInterval`,
 * socket.io'nun kendi ping/pong'u dahil) yavaşlatılabiliyor, bağlantı
 * koptuğunda `disconnect` event'i hiç ateşlenmiyor veya çok geç ateşleniyor.
 * Sayfa yenilemek (kullanıcının önerisi) çalışırdı ama kasiyerin yarım kalmış
 * bir işlemini kaybettirme riski taşırdı. Bunun yerine: periyodik + sekme-
 * görünürlük tetiklemeli bir "sağlık kontrolü" — `socket.connected` yanlışsa
 * `connect()` çağrılır (zaten bağlıyken/denerken çağırmak zararsız, socket.io
 * no-op'tur). Backend zaten reconnect anında son 5dk'lık cevapsız aramayı
 * tekrar yayınlıyor (`pending-caller-replay.ts`) — sayfa yenilemeye gerek
 * kalmadan aynı telafiyi sağlar.
 */
const WATCHDOG_INTERVAL_MS = 2 * 60 * 1000;
let watchdogStarted = false;

function ensureConnectionWatchdog(): void {
  if (watchdogStarted) return;
  watchdogStarted = true;

  const reconnectIfStale = (): void => {
    if (socket !== null && !socket.connected) {
      socket.connect();
    }
  };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') reconnectIfStale();
  });
  setInterval(reconnectIfStale, WATCHDOG_INTERVAL_MS);
}

/**
 * ADR-010 (denetim N-20) — sunucu bağlantıyı bilerek kestiyse (yetki değişti,
 * şifre sıfırlandı) ya da elimizdeki belirtecin süresi dolduysa socket.io
 * KENDİLİĞİNDEN yeniden bağlanmaz. Belirteç yenilenir (güncel rol sunucudan
 * gelir) ve bağlantı yeniden kurulur. Oturum gerçekten bittiyse yenileme
 * başarısız olur; çıkışı sonraki API isteğinin mevcut akışı yapar.
 */
const RECOVERY_MIN_GAP_MS = 30_000;

export function attachAuthRecovery(target: Socket, isCurrent: () => boolean): void {
  let lastAttempt = 0;
  let pending: ReturnType<typeof setTimeout> | null = null;
  const recover = (): void => {
    if (pending !== null || !isCurrent()) return;
    const wait = lastAttempt + RECOVERY_MIN_GAP_MS - Date.now();
    if (wait > 0) {
      // Peş peşe iki kesme (yanlış rol hemen düzeltildi) yutulmaz, ertelenir.
      pending = setTimeout(() => {
        pending = null;
        recover();
      }, wait);
      return;
    }
    lastAttempt = Date.now();
    refreshAccessToken().then(
      () => {
        // Bu sırada çıkış yapıldıysa sahipsiz bağlantı açılmaz.
        if (isCurrent()) target.connect();
      },
      (err: unknown) => {
        // Oturum bittiyse eski belirteçle bağlanmak denenmez; ağ hatasında
        // yenileme birazdan yeniden denenir.
        if (!isSessionEnded(err)) recover();
      },
    );
  };
  target.on('disconnect', (reason) => {
    if (reason === 'io server disconnect') recover();
  });
  target.on('connect_error', (err) => {
    const code = (err as Error & { data?: { code?: string } }).data?.code;
    if (code === 'AUTH_TOKEN_INVALID' || code === 'AUTH_TOKEN_MISSING') recover();
  });
}

export function connectSocket(accessToken: string): Socket {
  ensureConnectionWatchdog();
  if (socket?.connected) return socket;
  socket = io(`${env.VITE_SOCKET_URL}/realtime`, {
    // Her (yeniden) bağlanmada GÜNCEL belirteç gider; ilk bağlantıda store henüz
    // yazılmamış olabilir → parametre.
    auth: (cb) => {
      cb({ token: useAuthStore.getState().accessToken ?? accessToken });
    },
    transports: ['websocket', 'polling'],
    autoConnect: true,
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1_000,
    reconnectionDelayMax: 5_000,
  });
  const created = socket;
  attachAuthRecovery(created, () => socket === created);
  return socket;
}

export function disconnectSocket(): void {
  socket?.disconnect();
  socket = null;
}

function getSocket(): Socket | null {
  return socket;
}

/**
 * Declarative socket event subscription.
 * Re-binds when `event` changes; handler captured via ref to avoid stale closures.
 */
export function useSocketEvent<TPayload = unknown>(
  event: string,
  handler: (payload: TPayload) => void,
): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    const s = getSocket();
    if (!s) return;
    const cb = (payload: TPayload): void => handlerRef.current(payload);
    s.on(event, cb);
    return () => {
      s.off(event, cb);
    };
  }, [event]);
}

/**
 * Canlı Socket.IO bağlantı durumu. `connect`/`disconnect` event'lerini izler;
 * ekranlar "bağlantı kesik mi" göstergesi için kullanır (ADR-010, Session 70
 * KDS bağlantı göstergesi). Başlangıç değeri mevcut `socket.connected` —
 * yoksa `true` (mount anında yanlış "kesik" alarmı vermemek için; gerçekten
 * kesikse `disconnect` event'i düzeltir).
 */
export function useConnectionStatus(): { connected: boolean } {
  const [connected, setConnected] = useState<boolean>(
    () => getSocket()?.connected ?? true,
  );
  useSocketEvent('connect', () => {
    setConnected(true);
  });
  useSocketEvent('disconnect', () => {
    setConnected(false);
  });
  // Hiç kurulamayan ilk bağlantı `disconnect` üretmez (denetim N-157).
  useSocketEvent('connect_error', () => {
    setConnected(false);
  });
  return { connected };
}
