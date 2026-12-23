/**
 * Print-agent ağ-backoff (P11-A-03) + süreç yaşam-döngüsü (P11-B-02) yardımcıları.
 *
 * index.ts'ten ayrık tutulur: index.ts modül-seviyesinde `main()` çağırır →
 * doğrudan import test'i tetikler. Bu saf/izole fonksiyonlar ayrı modülde
 * birim-test edilebilir kalır (main() yan-etkisi olmadan).
 */

/** P11-A-03 — ağ-hatası backoff sınırları (hot-loop önleme). */
const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS = 15000;

/** setTimeout tabanlı await'lenebilir gecikme. */
export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * P11-A-03 — ardışık ağ/sunucu hatasında artan backoff: 0→1s→3s→9s→15s(cap).
 * `prevMs <= 0` (başarı sonrası reset) → taban. Cloud kesintisinde hot-loop
 * (CPU %100 + saniyelik log-flood → C: disk riski) yerine kademeli geri çekilme.
 */
export function computeBackoff(prevMs: number): number {
  const next = prevMs <= 0 ? BACKOFF_BASE_MS : prevMs * 3;
  return Math.min(next, BACKOFF_MAX_MS);
}

/** Sunucu yanıt verdi ve isteği reddetti (HTTP durumuyla). */
export class HttpStatusError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * Denetim N-158 — açılıştaki kayıt, sunucuya ULAŞILAMADIĞI sürece yeniden denenir.
 * Eskiden süreç kapanıyordu; nssm art arda kapanan servisi gittikçe seyrek açtığı
 * için (elektrik sonrası modem geç gelir) fişler internet döndükten sonra da
 * dakikalarca bekleyebiliyordu. Sunucunun reddi (4xx: yanlış anahtar) hata olarak
 * fırlatılır — onu beklemek düzeltmez.
 */
export async function retryWhileUnreachable<T>(
  attempt: () => Promise<T>,
  onRetry: (err: unknown, waitMs: number) => void,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<T> {
  let backoffMs = 0;
  for (;;) {
    try {
      return await attempt();
    } catch (err) {
      const refused =
        err instanceof HttpStatusError &&
        err.status < 500 &&
        err.status !== 408 &&
        err.status !== 429;
      if (refused) throw err;
      backoffMs = computeBackoff(backoffMs);
      onRetry(err, backoffMs);
      await wait(backoffMs);
    }
  }
}

/**
 * P11-B-02 — süreç yaşam-döngüsü handler'ları: SIGTERM/SIGINT'te temiz exit(0),
 * yakalanmamış hata/rejection'da temiz mesaj + exit(1) (nssm restart, ham-stack
 * yerine). Amaç: crash-loop'u kapatmak, ham-stack yerine operatör-mesajı.
 * NOT: in-flight yazımı DRAIN etmez (anında exit); veri-kaybı server-side
 * lazy-reclaim ile önlenir, ancak byte'lar yazıcıya gitmişken kesilirse reclaim
 * çift-baskı üretebilir — bu print-once idempotency (P11-A-02) ayrı ADR kapsamı.
 */
export function registerLifecycleHandlers(): void {
  const shutdown = (signal: string): void => {
    console.log(`[print-agent] ${signal} alındı — kapanılıyor.`);
    process.exit(0);
  };
  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
  process.on('unhandledRejection', (reason) => {
    console.error(
      '[print-agent] unhandledRejection:',
      reason instanceof Error ? reason.message : reason,
    );
    process.exit(1);
  });
  process.on('uncaughtException', (err) => {
    console.error('[print-agent] uncaughtException:', err.message);
    process.exit(1);
  });
}
