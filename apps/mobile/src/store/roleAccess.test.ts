import { describe, expect, it } from 'vitest';

import {
  canCreateTakeaway,
  canUseTableActions,
  type SessionRole,
} from './roleAccess';

/**
 * ADR-039 DoD 23a — "Paket Sipariş" FAB'ının rol görünürlüğü.
 *
 * **Bu testin neden var olduğunu okuyan kişi bilmeli:** Mutfak sekmesi
 * `MainTabs.tsx`'te KOŞULSUZ kayıtlıdır (Amd5 K7 — aşçı kuyruğu görmeye devam
 * etsin). Yani `kitchen` rolüyle giren kullanıcı bu ekranı AÇAR. Dolayısıyla
 * "mutfak terminaline sipariş oluşturma yetkisi vermeme" garantisinin istemci
 * tarafındaki TEK hattı `canCreateTakeaway`'dir. Bu koşul sessizce
 * gevşetilirse (ör. biri `kitchen`'ı kümeye eklerse) yalnız bu test kırılır.
 */
describe('canCreateTakeaway (ADR-039 K10.2/K10.4)', () => {
  it.each<SessionRole>(['admin', 'cashier', 'waiter'])(
    '%s → FAB GÖRÜNÜR',
    (role) => {
      expect(canCreateTakeaway(role)).toBe(true);
    },
  );

  it('kitchen → FAB GÖRÜNMEZ (mutfak terminali sipariş oluşturmaz)', () => {
    expect(canCreateTakeaway('kitchen')).toBe(false);
  });

  it('rol null (profil tazelenemedi) → FAB GİZLİ (güvenli yön)', () => {
    expect(canCreateTakeaway(null)).toBe(false);
  });

  it('rol undefined (profil hiç yüklenmedi) → FAB GİZLİ', () => {
    expect(canCreateTakeaway(undefined)).toBe(false);
  });
});

describe('canUseTableActions (denetim N-138)', () => {
  it('mutfakta ve rol bilinmezken kapalı, diğer rollerde açık', () => {
    expect(canUseTableActions('kitchen')).toBe(false);
    expect(canUseTableActions(null)).toBe(false);
    expect(canUseTableActions(undefined)).toBe(false);
    for (const role of ['admin', 'cashier', 'waiter'] as const) {
      expect(canUseTableActions(role)).toBe(true);
    }
  });
});
