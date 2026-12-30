import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AccessibilityInfo, Animated, Easing, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { connectionNotice } from '../realtime/connectionNotice';
import { useNetworkOffline } from '../realtime/useNetworkOffline';
import { useSocketStatus } from '../realtime/useSocketStatus';
import { useAuthStore } from '../store/auth';
import { buttonHeight, colors, minTouchTarget, shadow, spacing } from '../theme';

/**
 * The connection is gone or being looked for: a network sign with a ring turning
 * around it at the bottom right, no words (ADR-026 Amendment 8, asked for by the owner; it replaces both banners).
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
  const isWell = notice === null;
  const label = isWell
    ? t('common.connection.back')
    : notice === 'offline'
      ? t('common.offline')
      : notice === 'disconnected'
        ? t('common.connection.offline')
        : t('common.connection.connecting');
  const lost = notice === 'offline' || notice === 'disconnected';

  // Signing in and a short reconnect pass through these states: only a lasting one is shown.
  // Once it was shown, the good news is shown too, for a second.
  const [isShown, setIsShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setIsShown(!isWell), isWell ? BACK_FOR_MS : SHOWN_AFTER_MS);
    return () => clearTimeout(timer);
  }, [isWell]);

  const isSaid = isShown && (lost || isWell);
  useEffect(() => {
    if (isSaid) AccessibilityInfo.announceForAccessibility(label);
  }, [isSaid, label]);

  const turn = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!isShown) return;
    turn.setValue(0);
    const loop = Animated.loop(
      Animated.timing(turn, {
        toValue: 1,
        duration: TURN_MS,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [isShown, turn]);

  if (!isShown) return null;

  const color = isWell ? colors.available : lost ? colors.danger : colors.accent;
  const rotate = turn.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] });
  return (
    <View
      style={[styles.circle, { bottom: 2 * insets.bottom + ABOVE_BUTTONS }]}
      pointerEvents="none"
      accessible
      accessibilityRole="alert"
      accessibilityLabel={label}
    >
      <Animated.View
        style={[
          styles.ring,
          isWell ? { borderColor: color } : { borderTopColor: color, transform: [{ rotate }] },
        ]}
      />
      <MaterialCommunityIcons name={lost ? 'wifi-off' : 'wifi'} size={28} color={color} />
    </View>
  );
}

const SHOWN_AFTER_MS = 1000;
const BACK_FOR_MS = 1000;
const TURN_MS = 1000;
const SIZE = 64;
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
  ring: {
    ...StyleSheet.absoluteFillObject,
    margin: spacing.xs,
    borderRadius: SIZE / 2,
    borderWidth: 4,
    borderColor: colors.border,
  },
});
