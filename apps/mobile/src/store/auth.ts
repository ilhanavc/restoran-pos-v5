import * as SecureStore from 'expo-secure-store';
import type { LoginResponse, UserPublic } from '@restoran-pos/shared-types';
import { create } from 'zustand';

/**
 * Auth store (ADR-026 K4/K9 + Amendment 2026-06-29 PR-5d C).
 *
 * Tokens live in `expo-secure-store` (OS keychain / keystore — encrypted at
 * rest) AND mirrored in memory for synchronous reads by the navigator gate and
 * the fetch wrapper (which injects the access token and, on a 401, rotates via
 * the refresh token). Tokens are never logged (KVKK / no-PII rule). Unlike the
 * web (HttpOnly refresh cookie), the mobile refresh token is body-sourced
 * (ADR-002 §2.1), so it must be readable by JS — held here and persisted.
 *
 * `lastEmail` is kept across logouts (a "remember me" convenience): the next
 * login prefills the e-mail so the waiter re-enters only the password. It is
 * the waiter's own e-mail on the waiter's own device, encrypted at rest.
 */

const ACCESS_TOKEN_KEY = 'auth.accessToken';
const REFRESH_TOKEN_KEY = 'auth.refreshToken';
const LAST_EMAIL_KEY = 'auth.lastEmail';
/**
 * ADR-042 K1.7 — son başarılı işletme kodu (`tenants.slug`).
 *
 * `lastEmail` ile AYNI deseni izler: başarılı girişte yazılır, çıkışta
 * KORUNUR, açılışta hidrate edilir. SecureStore kullanılması kodun gizli
 * olmasından değil, mobilde zaten tek kalıcılık mekanizmasının o olmasındandır
 * (kod kişisel veri değildir, KVKK envanterinde işletme kodu olarak kayıtlı).
 */
const LAST_TENANT_SLUG_KEY = 'auth.lastTenantSlug';
/**
 * S105 — kullanıcı profili (id/ad/rol) artık KALICI.
 *
 * Eskiden yalnız token saklanıyordu; uygulama yeniden başladığında `user`
 * `null` kalıyordu. Bu, kimliğe/role bağlı HER özelliği sessizce bozuyordu:
 * S104'te "hep Kilitli" rozeti (#461) bu yüzden çıktı, S105'te de yönetici
 * ciro göstergesi aynı tuzağa düştü (admin oturumunda bile görünmedi).
 * SecureStore şifreli (Keychain/Keystore); e-posta zaten `auth.lastEmail`
 * ile saklanıyordu — yeni bir PII sınıfı eklemiyor.
 */
const USER_KEY = 'auth.user';

interface AuthState {
  user: UserPublic | null;
  accessToken: string | null;
  /** Body-sourced refresh token (mobile) — used for silent 401 refresh. */
  refreshToken: string | null;
  isAuthenticated: boolean;
  /** Last successfully used e-mail; prefilled on the login screen. */
  lastEmail: string | null;
  /**
   * Son BAŞARIYLA kullanılan işletme kodu; giriş ekranında önden doldurulur.
   * Yalnız başarıda yazılır — yanlış bir kodu kalıcılaştırmak kullanıcıyı her
   * girişte aynı ayırt edilemez 401'e düşürürdü.
   */
  lastTenantSlug: string | null;
  /**
   * Neden giriş ekranındayız? ADR-002 §13.6 (Amd7).
   *
   * `'session-ended'` → oturum sunucu tarafından sonlandırıldı (refresh 401/403
   * aldı, ör. reuse-detection aileyi iptal etti). Giriş ekranı bunu okuyup
   * kullanıcıya açıklar; aksi halde garson sebepsizce atılmış gibi hisseder.
   *
   * 🔑 PERSIST GEREKMEZ: navigasyon `App.tsx`'te koşullu render — reload yok,
   * yalnız remount → store bellekte yaşar. SecureStore'a yazmak gereksiz I/O
   * olurdu ve sebep kalıcılaşıp eski bir çıkışı yanlışlıkla gösterebilirdi.
   */
  logoutReason: 'session-ended' | null;
  /** Persist tokens + e-mail (+ işletme kodu) and flip the navigator gate. */
  login: (response: LoginResponse, tenantSlug?: string) => Promise<void>;
  /**
   * Replace the access token (and, when rotated, the refresh token) after a
   * silent refresh. Persists to secure-store; does NOT touch the gate/user.
   * `false` = the session changed meanwhile (logout / another login): nothing
   * was applied.
   */
  setTokens: (
    accessToken: string,
    refreshToken: string | undefined,
    /** The refresh token this answer belongs to (audit N-41). */
    issuedFor: string,
  ) => Promise<boolean>;
  /** Clear tokens (keep lastEmail) and reset to the unauthenticated state. */
  logout: () => Promise<void>;
  /** Read persisted tokens + profile + last e-mail on app start (best-effort). */
  hydrate: () => Promise<void>;
  /** S105 — sunucudan tazelenen profili yaz (rol değişimi + eski oturum boşluğu). */
  setUser: (user: UserPublic) => Promise<void>;
  /** Çıkış sebebini işaretle (ADR-002 §13.6). `logout()` sonrası çağrılır. */
  setLogoutReason: (reason: 'session-ended') => void;
  /** Giriş ekranı mesajı gösterdikten sonra temizler (tek kullanımlık). */
  clearLogoutReason: () => void;
}

async function persistToken(key: string, value: string | null): Promise<void> {
  if (value === null) await SecureStore.deleteItemAsync(key);
  else await SecureStore.setItemAsync(key, value);
}

export const useAuthStore = create<AuthState>((set, get) => ({
  user: null,
  accessToken: null,
  refreshToken: null,
  isAuthenticated: false,
  lastEmail: null,
  lastTenantSlug: null,
  logoutReason: null,

  login: async (response, tenantSlug) => {
    await SecureStore.setItemAsync(ACCESS_TOKEN_KEY, response.accessToken);
    if (response.refreshToken !== undefined) {
      await SecureStore.setItemAsync(REFRESH_TOKEN_KEY, response.refreshToken);
    }
    if (response.user.email !== null) {
      await SecureStore.setItemAsync(LAST_EMAIL_KEY, response.user.email);
    }
    // Kod gönderilmediyse kayıt SİLİNİR: kullanıcı bilerek boş bıraktıysa
    // (varsayılan işletme) bir sonraki açılışta eski kod geri gelmemeli.
    if (tenantSlug !== undefined && tenantSlug !== '') {
      await SecureStore.setItemAsync(LAST_TENANT_SLUG_KEY, tenantSlug);
    } else {
      await SecureStore.deleteItemAsync(LAST_TENANT_SLUG_KEY);
    }
    await SecureStore.setItemAsync(USER_KEY, JSON.stringify(response.user));
    set({
      user: response.user,
      accessToken: response.accessToken,
      refreshToken: response.refreshToken ?? null,
      isAuthenticated: true,
      lastEmail: response.user.email,
      lastTenantSlug: tenantSlug !== undefined && tenantSlug !== '' ? tenantSlug : null,
      // Başarılı giriş eski çıkış sebebini geçersiz kılar (ADR-002 §13.6).
      logoutReason: null,
    });
  },

  setTokens: async (accessToken, refreshToken, issuedFor) => {
    if (get().refreshToken !== issuedFor) return false;
    await SecureStore.setItemAsync(ACCESS_TOKEN_KEY, accessToken);
    if (refreshToken !== undefined) {
      // Refresh Token Rotation: persist the rotated token so the next refresh
      // uses the current family member (ADR-002 §4.3).
      await SecureStore.setItemAsync(REFRESH_TOKEN_KEY, refreshToken);
    }
    // Yazarken oturum değiştiyse cihazdaki kayıt GÜNCEL oturuma geri çevrilir.
    const current = get();
    if (current.refreshToken !== issuedFor) {
      await persistToken(ACCESS_TOKEN_KEY, current.accessToken);
      await persistToken(REFRESH_TOKEN_KEY, current.refreshToken);
      return false;
    }
    set((state) => ({
      accessToken,
      refreshToken: refreshToken ?? state.refreshToken,
    }));
    return true;
  },

  logout: async () => {
    // Tokens are cleared; lastEmail is intentionally KEPT so the next login
    // prefills the e-mail (remember-me convenience).
    //
    // ⚠️ `logoutReason` DA KORUNUR (ADR-002 §13.6): Zustand'ın `set`'i kısmi
    // birleştirme yapar, yalnız aşağıda sayılan alanlar değişir. Bu sayede
    // `logoutAndRevoke()` içindeki `logout()` sebebi silmez. Buradaki `set`
    // bir gün tam-değiştirmeye (`replace: true`) çevrilirse sebep sessizce
    // kaybolur ve giriş ekranı açıklamayı gösteremez.
    // Bellek ÖNCE (denetim N-41): süren bir yenileme oturumun bittiğini hemen
    // görür ve belirteçleri geri yazmaz.
    set({
      user: null,
      accessToken: null,
      refreshToken: null,
      isAuthenticated: false,
    });
    // Biri silinemese de diğerleri silinir ve çağıran (`logoutAndRevoke`)
    // sunucudaki iptale devam eder (denetim N-139): cihazda kalan belirteç
    // sunucuda ölü olur, oturum geri gelmez.
    await Promise.allSettled(
      [ACCESS_TOKEN_KEY, REFRESH_TOKEN_KEY, USER_KEY].map((key) =>
        SecureStore.deleteItemAsync(key),
      ),
    );
  },

  setUser: async (user) => {
    await SecureStore.setItemAsync(USER_KEY, JSON.stringify(user));
    set({ user });
  },

  setLogoutReason: (reason) => {
    set({ logoutReason: reason });
  },

  clearLogoutReason: () => {
    set({ logoutReason: null });
  },

  hydrate: async () => {
    // S105 — kullanıcı profili de geri yüklenir (eskiden YALNIZ token'lar
    // dönüyordu, `user` null kalıyordu → role/kimliğe bağlı her özellik
    // uygulama yeniden açıldığında sessizce kapanıyordu). Bozuk/eski kayıt
    // uygulamayı açılışta çökertmesin diye parse try/catch ile korunur.
    const [accessToken, refreshToken, lastEmail, lastTenantSlug, userRaw] =
      await Promise.all([
        SecureStore.getItemAsync(ACCESS_TOKEN_KEY),
        SecureStore.getItemAsync(REFRESH_TOKEN_KEY),
        SecureStore.getItemAsync(LAST_EMAIL_KEY),
        SecureStore.getItemAsync(LAST_TENANT_SLUG_KEY),
        SecureStore.getItemAsync(USER_KEY),
      ]);
    let user: UserPublic | null = null;
    if (userRaw !== null) {
      try {
        user = JSON.parse(userRaw) as UserPublic;
      } catch {
        user = null;
      }
    }
    if (accessToken !== null) {
      set({
        user,
        accessToken,
        refreshToken,
        isAuthenticated: true,
        lastEmail,
        lastTenantSlug,
      });
    } else {
      set({ lastEmail, lastTenantSlug });
    }
  },
}));
