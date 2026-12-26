import { Ionicons } from '@expo/vector-icons';
import { tableDisplayNo } from '@restoran-pos/shared-domain';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { isApiError } from '../../api/errors';
import type { ApiTable } from '../../api/tables';
import {
  buttonHeight,
  colors,
  minTouchTarget,
  radius,
  spacing,
} from '../../theme';
import {
  TargetTablePicker,
  groupTablesByArea,
  type TargetGroup,
} from './TargetTablePicker';
import { useAreas, useMergeTable, useTables } from './queries';

interface MergeTableSheetProps {
  visible: boolean;
  onClose: () => void;
  /** Source order being merged away (its items re-parent, then it closes). */
  orderId: string;
  /** Source table id — excluded from the picker. */
  sourceTableId: string;
  /** Region-local label of the source table ("Masa 3") for the confirm prompt. */
  sourceTableLabel: string;
  /** Called after the order is successfully merged. */
  onMerged: () => void;
}

/** Error code → i18n key for the merge failures the picker/confirm can surface. */
const MERGE_ERROR_KEY: Record<string, string> = {
  MERGE_TARGET_NOT_OCCUPIED: 'tables.merge.errors.targetNotOccupied',
  ORDER_HAS_PAYMENTS: 'tables.merge.errors.hasPayments',
  ORDER_HAS_DISCOUNT: 'tables.merge.errors.hasDiscount',
  MERGE_SAME_ORDER: 'tables.merge.errors.sameOrder',
  ORDER_NOT_DINE_IN: 'tables.merge.errors.notDineIn',
  ORDER_ALREADY_CLOSED: 'tables.merge.errors.alreadyClosed',
  ORDER_NOT_FOUND: 'tables.merge.errors.notFound',
};

/**
 * Adisyon Aktar alt-sheet (ADR-029 Karar K8 · ADR-028 MoveTableSheet ikizi).
 *
 * İki aşama: (1) hedef-masa seçici — YALNIZ DOLU (occupied + aktif sipariş var)
 * masalar, bölgeye göre gruplu, kaynak masa hariç, her kartta adisyon tutarı;
 * (2) hafif onay ("‹kaynak› adisyonu ‹hedef› masasına aktarılıp birleştirilsin
 * mi?"). Onaylanınca `POST /orders/:orderId/merge` çağrılır: kaynak kalemleri
 * hedefe re-parent edilir, kaynak sipariş `merged` kapanır; başarıda
 * `['tables']`+`['orders']` invalidate edilir (queries.useMergeTable). Hedef masa
 * eşzamanlı boşaldıysa (409 MERGE_TARGET_NOT_OCCUPIED) net mesaj gösterilir ve
 * liste yenilenir — seçici gerçeği yansıtsın (MoveTableSheet 409 paterni).
 * Birleştirme KALICI (K4: kaynak adisyon `merged` terminal, geri alınamaz);
 * ödemesiz adisyonlar backend guard'ıyla garanti (K3) → parasal idempotency-key
 * gerekmez.
 */
export function MergeTableSheet({
  visible,
  onClose,
  orderId,
  sourceTableId,
  sourceTableLabel,
  onMerged,
}: MergeTableSheetProps): React.JSX.Element {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const tablesQuery = useTables();
  const areasQuery = useAreas();
  const mergeMutation = useMergeTable();

  const [stage, setStage] = useState<'picker' | 'confirm'>('picker');
  const [target, setTarget] = useState<ApiTable | null>(null);

  // Fresh sheet on each open: back to the picker, clear prior selection/error.
  useEffect(() => {
    if (visible) {
      setStage('picker');
      setTarget(null);
      mergeMutation.reset();
    }
  }, [visible]);

  // DOLU (occupied + aktif sipariş var) masalar, kaynak hariç, bölgeye göre
  // gruplu; bölgeler areasQuery sırasına, orphan grubu en sona. Web paritesi.
  // Gruplama ADR-035'te ürün taşıma akışıyla ORTAKLAŞTI (groupTablesByArea);
  // aday filtresi burada kalır — bu akışın adayı yalnız DOLU masalardır.
  const groups = useMemo<TargetGroup[]>(() => {
    const occupied = (tablesQuery.data ?? []).filter(
      (tbl) =>
        tbl.status === 'occupied' &&
        tbl.active_order_id !== null &&
        tbl.id !== sourceTableId,
    );
    return groupTablesByArea(
      occupied,
      areasQuery.data ?? [],
      t('tables.group.unassigned'),
    );
  }, [tablesQuery.data, areasQuery.data, sourceTableId, t]);

  function labelFor(tbl: ApiTable): string {
    const n = tableDisplayNo(tbl);
    return n !== null ? t('tables.tableLabel', { number: n }) : tbl.code;
  }

  function chooseTable(tbl: ApiTable): void {
    setTarget(tbl);
    setStage('confirm');
  }

  function submit(): void {
    if (target === null) {
      return;
    }
    const targetTableId = target.id;
    mergeMutation.mutate(
      { orderId, tableId: targetTableId },
      {
        onSuccess: () => onMerged(),
        onError: (error) => {
          // Hata mesajı confirm aşamasında görünür kalır (#234 verify dersi) —
          // stage/target sıfırlanmaz. Hedef eşzamanlı boşaldı → listeyi arka
          // planda tazele ki "Geri" sonrası seçici gerçeği yansıtsın.
          if (
            isApiError(error) &&
            error.code === 'MERGE_TARGET_NOT_OCCUPIED'
          ) {
            void tablesQuery.refetch();
          }
        },
      },
    );
  }

  // Birleştirme işlenirken sheet'i kapatma (sonuç görünür kalsın).
  function handleClose(): void {
    if (mergeMutation.isPending) {
      return;
    }
    onClose();
  }

  const isLoading = tablesQuery.isPending || areasQuery.isPending;
  const isError = tablesQuery.isError || areasQuery.isError;
  const errorMessage =
    mergeMutation.error !== null && isApiError(mergeMutation.error)
      ? t(
          MERGE_ERROR_KEY[mergeMutation.error.code] ?? 'tables.merge.error',
        )
      : t('tables.merge.error');

  return (
    <Modal
      visible={visible}
      animationType="slide"
      transparent
      onRequestClose={handleClose}
      accessibilityViewIsModal
    >
      <Pressable
        style={styles.backdrop}
        onPress={handleClose}
        accessibilityElementsHidden
      />
      <View style={styles.sheetWrap} pointerEvents="box-none">
        <View style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, spacing.md) }]}>
          <View style={styles.handle} />
          <View style={styles.header}>
            <Text style={styles.title} numberOfLines={1}>
              {t('tables.merge.title')} · {sourceTableLabel}
            </Text>
            <Pressable
              style={styles.closeBtn}
              onPress={handleClose}
              accessibilityRole="button"
              accessibilityLabel={t('common.close')}
            >
              <Ionicons name="close" size={24} color={colors.textPrimary} />
            </Pressable>
          </View>

          {isLoading ? (
            <View style={styles.centerBox}>
              <ActivityIndicator color={colors.slate} />
              <Text style={styles.centerText}>{t('tables.merge.loading')}</Text>
            </View>
          ) : isError ? (
            <View style={styles.centerBox}>
              <Text style={styles.centerText}>
                {t('tables.merge.loadError')}
              </Text>
              <Pressable
                style={styles.secondaryBtn}
                onPress={() => {
                  void tablesQuery.refetch();
                  void areasQuery.refetch();
                }}
                accessibilityRole="button"
                accessibilityLabel={t('common.retry')}
              >
                <Text style={styles.secondaryText}>{t('common.retry')}</Text>
              </Pressable>
            </View>
          ) : stage === 'confirm' && target !== null ? (
            <>
              <Text style={styles.confirmMessage}>
                {t('tables.merge.confirmMessage', {
                  source: sourceTableLabel,
                  target: labelFor(target),
                })}
              </Text>
              <Text style={styles.confirmHint}>
                {t('tables.merge.confirmHint')}
              </Text>
              {mergeMutation.isError ? (
                <Text style={styles.errorText}>{errorMessage}</Text>
              ) : null}
              <View style={styles.confirmRow}>
                <Pressable
                  style={({ pressed }) => [
                    styles.secondaryBtn,
                    styles.confirmBtn,
                    pressed && styles.pressed,
                    mergeMutation.isPending && styles.disabled,
                  ]}
                  onPress={() => setStage('picker')}
                  disabled={mergeMutation.isPending}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: mergeMutation.isPending }}
                  accessibilityLabel={t('tables.merge.back')}
                >
                  <Text style={styles.secondaryText}>
                    {t('tables.merge.back')}
                  </Text>
                </Pressable>
                <Pressable
                  style={({ pressed }) => [
                    styles.primaryBtn,
                    styles.confirmBtn,
                    pressed && styles.pressed,
                    mergeMutation.isPending && styles.disabled,
                  ]}
                  onPress={submit}
                  disabled={mergeMutation.isPending}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: mergeMutation.isPending }}
                  accessibilityLabel={t('tables.merge.confirm')}
                >
                  {mergeMutation.isPending ? (
                    <>
                      <ActivityIndicator color={colors.slateText} />
                      <Text style={styles.primaryText}>
                        {t('tables.merge.merging')}
                      </Text>
                    </>
                  ) : (
                    <Text style={styles.primaryText}>
                      {t('tables.merge.confirm')}
                    </Text>
                  )}
                </Pressable>
              </View>
            </>
          ) : groups.length === 0 ? (
            <View style={styles.centerBox}>
              <Text style={styles.centerText}>{t('tables.merge.noTarget')}</Text>
              <Pressable
                style={styles.secondaryBtn}
                onPress={onClose}
                accessibilityRole="button"
                accessibilityLabel={t('common.close')}
              >
                <Text style={styles.secondaryText}>{t('common.close')}</Text>
              </Pressable>
            </View>
          ) : (
            <>
              <Text style={styles.prompt}>{t('tables.merge.choosePrompt')}</Text>
              <TargetTablePicker groups={groups} onSelect={chooseTable} />
            </>
          )}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.45)',
  },
  sheetWrap: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  sheet: {
    backgroundColor: colors.background,
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.md,
    maxHeight: '80%',
  },
  handle: {
    alignSelf: 'center',
    width: 40,
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.border,
    marginTop: spacing.sm,
    marginBottom: spacing.sm,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.sm,
  },
  title: {
    flex: 1,
    fontSize: 18,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  closeBtn: {
    width: minTouchTarget,
    height: minTouchTarget,
    alignItems: 'center',
    justifyContent: 'center',
  },
  centerBox: {
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.xl,
  },
  centerText: {
    fontSize: 16,
    color: colors.textSecondary,
    textAlign: 'center',
  },
  prompt: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.textSecondary,
    marginBottom: spacing.sm,
  },
  confirmMessage: {
    fontSize: 17,
    fontWeight: '600',
    color: colors.textPrimary,
    textAlign: 'center',
    marginBottom: spacing.sm,
  },
  confirmHint: {
    fontSize: 14,
    color: colors.textSecondary,
    textAlign: 'center',
    marginBottom: spacing.md,
  },
  errorText: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.danger,
    textAlign: 'center',
    marginBottom: spacing.sm,
  },
  confirmRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  confirmBtn: {
    flex: 1,
  },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    height: buttonHeight,
    borderRadius: radius.md,
    backgroundColor: colors.slate,
  },
  primaryText: {
    color: colors.slateText,
    fontSize: 17,
    fontWeight: '800',
  },
  secondaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    height: buttonHeight,
    paddingHorizontal: spacing.lg,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  secondaryText: {
    color: colors.textPrimary,
    fontSize: 17,
    fontWeight: '700',
  },
  pressed: {
    opacity: 0.7,
  },
  disabled: {
    opacity: 0.5,
  },
});
