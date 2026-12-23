import {
  classifyRefreshFailure,
  type RefreshFailure,
} from '@restoran-pos/shared-domain';
import { RefreshResponseSchema } from '@restoran-pos/shared-types';
import axios, { AxiosError, type AxiosRequestConfig } from 'axios';
import { env } from './env';
import { useAuthStore } from '../store/auth';
import { SUBSCRIPTION_LOCKED_EVENT } from './subscription-events';

/**
 * Axios instance for the cloud backend.
 * - withCredentials: true → refresh httpOnly cookie is sent automatically.
 * - Authorization header injected from in-memory access token (Zustand).
 * - 401 interceptor: single-flight refresh + retry; on refresh failure → clear + redirect.
 *
 * ADR-002 §3 (token transport), ADR-011 §3 (auth flow).
 */
const REQUEST_TIMEOUT_MS = 15_000;
/**
 * Refresh çağrısının timeout'u. `api` instance'ının timeout'u düz
 * `axios.post`'a uygulanmadığı için AÇIKÇA verilmek zorunda (ADR-002 §13.4).
 * Değer `apiRequest`/instance ile aynı tutuluyor — tutarlılık; refresh'i daha
 * kısa tutmak ayrı bir karar ister.
 */
const REFRESH_TIMEOUT_MS = REQUEST_TIMEOUT_MS;

/**
 * Oturumun sunucu tarafından sonlandırıldığını giriş sayfasına taşıyan
 * tek-kullanımlık bayrak (ADR-002 §13.5).
 *
 * 🔑 NEDEN `sessionStorage`, NEDEN STORE DEĞİL: `useAuthStore` persist
 * EDİLMİYOR (`store/auth.ts` — salt bellekte) ve aşağıdaki yönlendirme
 * `window.location.href` ile **tam sayfa reload** yapıyor → store sıfırlanır,
 * bayrak kaybolur. `sessionStorage` sekme ömrü boyunca yaşar, sekme kapanınca
 * gider — geçici bir UI bilgisi için doğru yer.
 */
const SESSION_ENDED_FLAG = 'auth.sessionEndedAt';

/**
 * Bayrak ne kadar süre "taze" sayılır.
 *
 * 🔑 NEDEN ZAMAN KUTUSU, NEDEN "OKUNDUĞUNDA SİL" DEĞİL:
 * İlk tasarım bayrağı okurken siliyordu ("tek kullanımlık"). Bu, giriş
 * sayfasının **tam bir kez** mount olmasını varsayıyordu. E2E'de ampirik
 * olarak çürüdü: oturum sonlandıktan sonra `/login`'de ek bir navigasyon
 * yaşanıyor (`clearAuth()` → `ProtectedRoute` SPA yönlendirmesi ile
 * `window.location.href` yarışıyor) ve mount sayısı DETERMİNİSTİK DEĞİL.
 * Bayrak ilk mount'ta tüketilip ikincisinde boş bulunuyor, mesaj kayboluyordu.
 *
 * Zaman kutusu bu varsayımı tamamen kaldırır: kaç kez okunursa okunsun,
 * pencere içinde doğru cevabı verir. Pencere dışında kendiliğinden susar, yani
 * kullanıcı günler sonra eski bir çıkışı okumaz.
 */
const SESSION_ENDED_TTL_MS = 60_000;

/** Bayrağı yaz. Depolama engelliyse (private mode) akışı BOZMA. */
function markSessionEnded(): void {
  try {
    sessionStorage.setItem(SESSION_ENDED_FLAG, String(Date.now()));
  } catch {
    // Bayrak kaybolur, kullanıcı açıklama görmez — ama çıkış akışı sürer.
  }
}

/**
 * Oturum YAKIN ZAMANDA sunucu tarafından sonlandırıldı mı? Yan etkisizdir
 * (silmez) — bkz. {@link SESSION_ENDED_TTL_MS}.
 */
export function wasSessionRecentlyEnded(): boolean {
  try {
    const raw = sessionStorage.getItem(SESSION_ENDED_FLAG);
    if (raw === null) return false;
    const at = Number(raw);
    if (!Number.isFinite(at)) return false;
    if (Date.now() - at > SESSION_ENDED_TTL_MS) {
      sessionStorage.removeItem(SESSION_ENDED_FLAG);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Başarılı giriş bayrağı geçersiz kılar — mesaj bir daha gösterilmez. */
export function clearSessionEndedFlag(): void {
  try {
    sessionStorage.removeItem(SESSION_ENDED_FLAG);
  } catch {
    // yoksay
  }
}

export const api = axios.create({
  baseURL: env.VITE_API_BASE_URL,
  withCredentials: true,
  timeout: REQUEST_TIMEOUT_MS,
});

api.interceptors.request.use((config) => {
  const token = useAuthStore.getState().accessToken;
  if (token) {
    config.headers.set('Authorization', `Bearer ${token}`);
  }
  // CSRF-lite (backend auth.ts:164): /auth/refresh çağrılarında zorunlu header.
  if (config.url === '/auth/refresh') {
    config.headers.set('X-Refresh-Request', '1');
  }
  return config;
});

interface RetryableConfig extends AxiosRequestConfig {
  _retry?: boolean;
  url?: string;
}

let refreshPromise: Promise<string> | null = null;

/**
 * 2xx geldi ama gövde `RefreshResponseSchema`'ya uymuyor. Statüyü taşır ki
 * sınıflandırıcı doğru kararı verebilsin (2xx → `keep-session`).
 */
class RefreshContractError extends Error {
  constructor(readonly status: number) {
    super('refresh response contract mismatch');
    this.name = 'RefreshContractError';
  }
}

async function performRefresh(): Promise<string> {
  const userBefore = useAuthStore.getState().user?.id;
  // Plain axios call (no interceptor recursion).
  // CSRF-lite (backend auth.ts:164): X-Refresh-Request header şart.
  const res = await axios.post<{ accessToken: string }>(
    `${env.VITE_API_BASE_URL}/auth/refresh`,
    {},
    {
      withCredentials: true,
      headers: { 'X-Refresh-Request': '1' },
      // 🔴 TIMEOUT AÇIKÇA VERİLİR — ADR-002 §13.4.
      // Bu DÜZ `axios.post`, yukarıdaki `api` instance'ı DEĞİL → instance'ın
      // `timeout: 15_000`'i buraya UYGULANMAZ ve axios varsayılanı sınırsızdır.
      // Asıl kazanç beklemeyi kısaltmak değil **canlılık (liveness)**: çağıran
      // `refreshPromise ??= performRefresh().finally(() => refreshPromise = null)`
      // ile single-flight yapıyor ve `finally` yalnız promise SETTLE olunca
      // koşuyor. Timeout yokken takılan bağlantıda promise settle olmaz →
      // `refreshPromise` null'a dönmez → sonraki her 401 aynı ölü promise'i
      // bekler → uygulama SESSİZCE kilitlenir.
      timeout: REFRESH_TIMEOUT_MS,
    },
  );
  // 🔴 GÖVDE DOĞRULAMASI ŞART (güvenlik kapısı CONCERN-3, ADR-002 §13.3
  // Düzeltme 2). Önce doğrulama YOKTU: `res.data.accessToken` `undefined` ise
  // promise **başarıyla çözülüyor**, store'a geçersiz token yazılıyor, kullanıcı
  // ne mesaj görüyor ne çıkıyor → **sonsuz 401 döngüsü**. Mobil aynı girdiyi
  // `safeParse` ile yakalıyordu; paylaşılan sınıflandırıcı davranış birliğini
  // garanti etmiyor, çünkü GİRDİ üretimi paylaşılmıyordu.
  const parsed = RefreshResponseSchema.safeParse(res.data);
  if (!parsed.success) {
    // 2xx ama kontrata uymayan gövde → sunucu/deploy uyumsuzluğu, kimlik
    // sorunu değil → sınıflandırıcı `keep-session` verir (status 2xx).
    throw new RefreshContractError(res.status);
  }
  // Denetim N-41 — bu sırada çıkış yapıldıysa ya da başka biri giriş yaptıysa
  // yanıt eski oturuma aittir, yazılmaz.
  if (useAuthStore.getState().user?.id !== userBefore) {
    throw new Error('session changed during refresh');
  }
  const newToken = parsed.data.accessToken;
  useAuthStore.getState().setAccessToken(newToken);
  syncRole(newToken);
  return newToken;
}

/**
 * Audit N-96 — the server puts the CURRENT role into every new token. Without
 * this a person whose role changed kept the old menus until the next login.
 * Display only; the server decides on every request.
 */
function syncRole(accessToken: string): void {
  const { user, setAuth } = useAuthStore.getState();
  if (user === null) return;
  try {
    const payload = accessToken.split('.')[1] ?? '';
    const { sub, role } = JSON.parse(
      atob(payload.replace(/-/g, '+').replace(/_/g, '/')),
    ) as { sub?: unknown; role?: unknown };
    // Another tab may have signed in as someone else: not this person's role.
    if (sub === user.id && typeof role === 'string' && role !== user.role) {
      setAuth(accessToken, { ...user, role: role as typeof user.role });
    }
  } catch {
    // Unreadable payload: keep the profile as it is.
  }
}

function toRefreshFailure(err: unknown): RefreshFailure {
  // 2xx ama gövde bozuk — statüyü taşı, sınıflandırıcı keep-session verir.
  if (err instanceof RefreshContractError) return { kind: 'http', status: err.status };
  const status = (err as AxiosError).response?.status;
  // Yanıt YOK → ağ hatası / timeout / abort.
  return status === undefined ? { kind: 'network' } : { kind: 'http', status };
}

/** True when the server refused the session, false for a network/server problem. */
export function isSessionEnded(err: unknown): boolean {
  return classifyRefreshFailure(toRefreshFailure(err)) === 'session-ended';
}

/** One refresh at a time, shared by the interceptor and the realtime socket. */
export function refreshAccessToken(): Promise<string> {
  refreshPromise ??= performRefresh().finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}

api.interceptors.response.use(
  (response) => response,
  async (error: AxiosError) => {
    const original = error.config as RetryableConfig | undefined;
    const status = error.response?.status;

    const isRefreshable =
      status === 401 &&
      !!original &&
      !original._retry &&
      original.url !== '/auth/refresh' &&
      original.url !== '/auth/login';

    // ADR-053 K8.3 — a write refused because the account is locked: let the
    // subscription banner refresh now. The screen shows `error.SUBSCRIPTION_LOCKED`
    // through its usual `getErrorMessage` path (no second toast here).
    if (
      status === 403 &&
      (error.response?.data as { error?: { code?: string } } | undefined)?.error?.code ===
        'SUBSCRIPTION_LOCKED' &&
      typeof window !== 'undefined'
    ) {
      window.dispatchEvent(new Event(SUBSCRIPTION_LOCKED_EVENT));
    }

    if (!isRefreshable) {
      return Promise.reject(error);
    }

    original._retry = true;

    try {
      const token = await refreshAccessToken();
      const headers = original.headers ?? {};
      // axios v1 supports plain object header assignment.
      (headers as Record<string, string>)['Authorization'] = `Bearer ${token}`;
      original.headers = headers;
      return api(original);
    } catch (refreshErr) {
      // ADR-002 §13 (Amd7) — AĞ HATASI İLE 401 BURADA AYRILIR.
      //
      // Önceden bu `catch` ayrım yapmıyordu: refresh'in HER hatası
      // `clearAuth()` + tam sayfa reload demekti. Şebeke bir an titrediğinde
      // kasiyer, token'ı sunucuda hâlâ GEÇERLİ olmasına rağmen sipariş
      // ortasında giriş ekranına atılıyor ve in-memory state'i kaybediyordu.
      if (!isSessionEnded(refreshErr)) {
        // Oturuma DOKUNMA, yönlendirme YOK. Hata olduğu gibi reject edilir →
        // `lib/error.ts` `getErrorMessage` yanıt yokluğunu görüp mevcut
        // `auth.error.networkError` metnini gösterir. Yeni metin gerekmez.
        return Promise.reject(refreshErr);
      }

      // Oturum gerçekten bitti: sebebi reload'un ötesine taşı, sonra mevcut
      // yönlendirme akışını DEĞİŞTİRMEDEN sürdür (mekanizma değişikliği
      // kapsam dışı — ADR §13.5/§13.8).
      markSessionEnded();
      useAuthStore.getState().clearAuth();
      if (typeof window !== 'undefined' && window.location.pathname !== '/login') {
        window.location.href = '/login';
      }
      return Promise.reject(refreshErr);
    }
  },
);
