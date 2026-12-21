/**
 * Yerel takvim gününü `YYYY-MM-DD`'ye çevirir.
 *
 * `toISOString()` KULLANILMAZ — o UTC'ye kaydırır ve Türkiye saatiyle akşam
 * girilen bir gün "yarın" olarak gider. Sunucu pencereyi zaten tenant
 * timezone'unda keser (ADR-026 Amd5 K5); istemcinin tek işi doğru takvim
 * gününü yazmaktır.
 */
export function toDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** `now`'a göre `offset` gün kaydırılmış yerel gün (offset <= 0). */
export function dayFromOffset(offset: number, now: Date): Date {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + offset);
  return date;
}
