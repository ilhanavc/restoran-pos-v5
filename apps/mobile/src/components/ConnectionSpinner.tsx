import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AccessibilityInfo, ActivityIndicator, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { connectionNotice } from '../realtime/connectionNotice';
import { useNetworkOffline } from '../realtime/useNetworkOffline';
import { useSocketStatus } from '../realtime/useSocketStatus';
import { useAuthStore } from '../store/auth';
import { buttonHeight, colors, minTouchTarget, shadow, spacing } from '../theme';

/**
 * The connection is gone or being looked for: a small turning circle at the bottom right,
 * nothing else (ADR-026 Amendment 8, asked for by the owner; it replaces both banners).
 *
 * One place for every screen: above the tab bar and the "Paket Sipariş" button of the kitchen
 * screen, which is also above the save bar. Touches go through it. A sheet (RN `Modal`) covers it.
 */
export function ConnectionSpinner(): React.JSX.Element | null {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const signedIn = useAuthStore((state) => state.isAuthenticated);
  const notice = connectionNotice({
    offline: useNetworkOffline(),
    signedIn,
    status: useSocketStatus(),
  });

  // The circle has no words, so the reason is given to the screen reader.
  const label =
    notice === 'offline'
      ? t('common.offline')
      : notice === 'disconnected'
        ? t('common.connection.offline')
        : t('common.connection.connecting');
  const lost = notice === 'offline' || notice === 'disconnected';

  // Signing in and a short reconnect pass through these states: only a lasting one is shown.
  const isWell = notice === null;
  const [lasting, setLasting] = useState(false);
  useEffect(() => {
    if (isWell) {
      setLasting(false);
      return;
    }
    const timer = setTimeout(() => setLasting(true), SHOWN_AFTER_MS);
    return () => clearTimeout(timer);
  }, [isWell]);

  useEffect(() => {
    if (lasting && lost) AccessibilityInfo.announceForAccessibility(label);
  }, [lasting, lost, label]);

  if (isWell || !lasting) return null;

  return (
    <View
      style={[styles.circle, { bottom: 2 * insets.bottom + ABOVE_BUTTONS }]}
      pointerEvents="none"
      accessible
      accessibilityRole="alert"
      accessibilityLabel={label}
    >
      <ActivityIndicator color={lost ? colors.danger : colors.accent} />
    </View>
  );
}

const SHOWN_AFTER_MS = 1000;
const SIZE = 44;
/**
 * Tab bar, then the button of the kitchen screen with its margin, then a gap. The bottom inset
 * comes on top twice: the tab bar and that button both leave room for it.
 */
const ABOVE_BUTTONS = minTouchTarget + spacing.md + buttonHeight + spacing.sm;

const styles = StyleSheet.create({
  circle: {
    position: 'absolute',
    right: spacing.md,
    width: SIZE,
    height: SIZE,
    borderRadius: SIZE / 2,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.background,
    ...shadow,
  },
});
