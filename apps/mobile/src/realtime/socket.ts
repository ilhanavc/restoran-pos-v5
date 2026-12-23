import { io, type Socket } from 'socket.io-client';

import { refreshAccessToken } from '../api/http';
import { SOCKET_BASE_URL } from '../config';
import { useAuthStore } from '../store/auth';

/**
 * Socket.IO singleton (ADR-010 §11.6 + ADR-026 Amendment 2026-06-29 PR-5d D).
 *
 * One connection to the `/realtime` namespace for the app's lifetime, authed by
 * the access token in the handshake (`auth.token`) — same contract as the web
 * client (apps/web/src/lib/socket.ts). The realtime bridge (App.tsx) subscribes
 * to `orders.*` and invalidates the tables board so a teammate's change (or this
 * waiter's own save) refreshes the live masa cards. `socket.io-client` is pure
 * JS over RN's WebSocket — no native module, Expo Go compatible.
 */
let socket: Socket | null = null;

/**
 * ADR-026 Amendment 2 K1 — socket durum aboneliği (Masalar header göstergesi).
 * Event-tabanlı, poll yok: 'connect' → connected · 'disconnect' → disconnected
 * · manager 'reconnect_attempt' / connect çağrısı → connecting. UI tarafı
 * `useSocketStatus` (useSyncExternalStore) ile okur.
 */
export type SocketStatus = 'connected' | 'connecting' | 'disconnected';

let socketStatus: SocketStatus = 'disconnected';
/** ADR-026 Amd2 K1a — ardışık başarısız bağlantı denemesi sayacı (eşik: 2). */
let consecutiveConnectFailures = 0;
const statusListeners = new Set<() => void>();

function setSocketStatus(next: SocketStatus): void {
  if (socketStatus === next) return;
  socketStatus = next;
  statusListeners.forEach((listener) => listener());
}

export function getSocketStatus(): SocketStatus {
  return socketStatus;
}

export function subscribeSocketStatus(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

/**
 * ADR-010 (denetim N-20) — sunucu bağlantıyı bilerek kestiyse (yetki değişti,
 * şifre sıfırlandı) ya da elimizdeki belirtecin süresi dolduysa socket.io
 * KENDİLİĞİNDEN yeniden bağlanmaz. Belirteç yenilenir (güncel rol sunucudan
 * gelir) ve bağlantı yeniden kurulur. Oturum gerçekten bittiyse yenileme
 * başarısız olur; çıkışı sonraki API isteğinin mevcut akışı yapar.
 */
const RECOVERY_MIN_GAP_MS = 30_000;

export function attachAuthRecovery(target: Socket): void {
  let lastAttempt = 0;
  const recover = (reconnectAnyway: boolean): void => {
    if (Date.now() - lastAttempt < RECOVERY_MIN_GAP_MS) return;
    lastAttempt = Date.now();
    refreshAccessToken()
      .then(() => target.connect())
      .catch(() => {
        // Ağ yoksa bağlantı denemesi socket.io'nun kendi tekrarına bırakılır.
        if (reconnectAnyway && useAuthStore.getState().accessToken !== null) target.connect();
      });
  };
  target.on('disconnect', (reason) => {
    if (reason === 'io server disconnect') recover(true);
  });
  target.on('connect_error', (err) => {
    const code = (err as Error & { data?: { code?: string } }).data?.code;
    if (code === 'AUTH_TOKEN_INVALID' || code === 'AUTH_TOKEN_MISSING') recover(false);
  });
}

/**
 * Connect (or, if already created, re-arm with the latest token and reconnect).
 * Reusing the instance keeps a single connection across silent token rotations.
 */
export function connectSocket(accessToken: string): Socket {
  if (socket !== null) {
    socket.auth = { token: accessToken };
    if (!socket.connected) {
      setSocketStatus('connecting');
      socket.connect();
    }
    return socket;
  }
  setSocketStatus('connecting');
  socket = io(`${SOCKET_BASE_URL}/realtime`, {
    auth: { token: accessToken },
    transports: ['websocket', 'polling'],
    autoConnect: true,
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1_000,
    reconnectionDelayMax: 5_000,
  });
  // ADR-026 Amd2 K1a (hci-gate BLOCKER fix) — durum makinesi eşikli:
  // 'disconnect' YALNIZ kurulmuş bağlantı kopunca ateşlenir; hiç
  // bağlanamamış soğuk-başlangıçta (internet/sunucu yok) eski eşleme
  // noktayı sonsuza dek amber'de bırakıyordu. Kural: connect_error ardışık
  // ≥2 → 'disconnected' (tek hata amber kalır — kısa blip kırmızı
  // FLAŞLAMAZ, rush-hour flicker yapısal önlenir); kurulu-bağlantı kopması
  // → 'connecting' (otomatik reconnect zaten başlıyor — dürüst sinyal);
  // 'connect' → sayaç sıfır + ANINDA yeşil (iyi haber bekletilmez).
  attachAuthRecovery(socket);
  socket.on('connect', () => {
    consecutiveConnectFailures = 0;
    setSocketStatus('connected');
  });
  socket.on('connect_error', () => {
    consecutiveConnectFailures += 1;
    if (consecutiveConnectFailures >= 2) {
      setSocketStatus('disconnected');
    }
  });
  socket.on('disconnect', () => setSocketStatus('connecting'));
  socket.io.on('reconnect_attempt', () => {
    if (consecutiveConnectFailures < 2) {
      setSocketStatus('connecting');
    }
  });
  return socket;
}

export function disconnectSocket(): void {
  socket?.disconnect();
  socket = null;
  setSocketStatus('disconnected');
}
