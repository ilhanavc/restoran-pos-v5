import type { LoginResponse } from '@restoran-pos/shared-types';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AccessibilityInfo,
  ActivityIndicator,
  BackHandler,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { loginWithCode, resendLoginCode } from '../api/client';
import { isApiError, LOGIN_CODE_INVALID } from '../api/errors';
import {
  digitsOf,
  isChallengeExpired,
  MAX_CODE_RESENDS,
  resendErrorKey,
  signInErrorKey,
} from '../api/loginCode';
import { buttonHeight, colors, inputHeight, minTouchTarget, radius, spacing } from '../theme';

interface LoginCodeStepProps {
  challenge: string;
  onSignedIn: (response: LoginResponse) => Promise<void>;
  /** Back to the password form; `expired` = the code can no longer be used. */
  onBack: (reason: 'cancelled' | 'expired') => void;
}

/**
 * ADR-062 K2 — second step of the sign-in: the 6-digit code from the email.
 * No "do not ask on this device" here: the app keeps no cookies and its session
 * is long-lived, so the code is asked only on a new sign-in.
 */
export function LoginCodeStep({ challenge, onSignedIn, onBack }: LoginCodeStepProps): React.JSX.Element {
  const { t } = useTranslation();
  const [code, setCode] = useState('');
  const [focused, setFocused] = useState(false);
  const [busy, setBusy] = useState<'verify' | 'resend' | null>(null);
  const [resends, setResends] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [resent, setResent] = useState(false);
  const input = useRef<TextInput>(null);

  // Android back returns to the password form instead of leaving the app.
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (busy === null) onBack('cancelled');
      return true;
    });
    return () => subscription.remove();
  }, [busy, onBack]);

  const message = error ?? (resent ? t('auth.loginCode.resent') : null);
  useEffect(() => {
    if (message !== null) AccessibilityInfo.announceForAccessibility(message);
  }, [message]);

  const onVerify = async (): Promise<void> => {
    if (code.length !== 6 || busy !== null) return;
    setError(null);
    setResent(false);
    setBusy('verify');
    try {
      await onSignedIn(await loginWithCode(challenge, code));
    } catch (failure) {
      if (isChallengeExpired(failure)) {
        onBack('expired');
        return;
      }
      setError(t(signInErrorKey(failure)));
      setBusy(null);
      // A lost connection keeps the typed code, so it can simply be sent again.
      if (isApiError(failure) && failure.code === LOGIN_CODE_INVALID) {
        setCode('');
        input.current?.focus();
      }
    }
  };

  const onResend = async (): Promise<void> => {
    if (busy !== null) return;
    setError(null);
    setResent(false);
    setBusy('resend');
    try {
      await resendLoginCode(challenge);
      setResends((count) => count + 1);
      setCode('');
      setResent(true);
      input.current?.focus();
    } catch (failure) {
      if (isChallengeExpired(failure)) {
        onBack('expired');
        return;
      }
      setError(t(resendErrorKey(failure)));
    }
    setBusy(null);
  };

  const submitDisabled = code.length !== 6 || busy !== null;

  return (
    <SafeAreaView style={styles.safe} edges={['bottom']}>
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView
          contentContainerStyle={styles.scroll}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
        >
          <Text style={styles.title} accessibilityRole="header">
            {t('auth.loginCode.title')}
          </Text>
          <Text style={styles.body}>{t('auth.loginCode.body')}</Text>

          <View style={styles.field}>
            <Text style={styles.label}>{t('auth.loginCode.label')}</Text>
            <TextInput
              ref={input}
              style={[
                styles.input,
                focused && styles.inputFocused,
                error !== null && styles.inputError,
              ]}
              value={code}
              // Not `editable={false}` while busy: that closes the keyboard and a
              // locked field cannot take the focus back after a wrong code.
              onChangeText={(text) => {
                if (busy !== null) return;
                setCode(digitsOf(text));
                if (error !== null) setError(null);
              }}
              accessibilityLabel={t('auth.loginCode.label')}
              keyboardType="number-pad"
              textContentType="oneTimeCode"
              autoComplete="one-time-code"
              returnKeyType="done"
              blurOnSubmit={false}
              onSubmitEditing={() => {
                void onVerify();
              }}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              autoFocus
            />
            {message !== null ? (
              <Text style={error !== null ? styles.errorText : styles.infoText}>{message}</Text>
            ) : null}
          </View>

          <Pressable
            style={({ pressed }) => [
              styles.submit,
              submitDisabled && busy !== 'verify' && styles.disabled,
              pressed && styles.pressed,
            ]}
            onPress={() => {
              void onVerify();
            }}
            disabled={submitDisabled}
            accessibilityRole="button"
            accessibilityState={{ disabled: submitDisabled, busy: busy === 'verify' }}
          >
            {busy === 'verify' ? <ActivityIndicator color={colors.slateText} /> : null}
            <Text style={styles.submitText}>
              {busy === 'verify' ? t('auth.login.submitting') : t('auth.login.submit')}
            </Text>
          </Pressable>

          {resends < MAX_CODE_RESENDS ? (
            <Pressable
              style={({ pressed }) => [
                styles.link,
                busy !== null && styles.disabled,
                pressed && styles.pressed,
              ]}
              onPress={() => {
                void onResend();
              }}
              disabled={busy !== null}
              accessibilityRole="button"
              accessibilityState={{ disabled: busy !== null, busy: busy === 'resend' }}
            >
              <Text style={styles.linkText}>
                {busy === 'resend' ? t('auth.loginCode.resending') : t('auth.loginCode.resend')}
              </Text>
            </Pressable>
          ) : (
            <Text style={styles.infoText}>{t('auth.loginCode.noMoreResends')}</Text>
          )}

          <Pressable
            style={({ pressed }) => [
              styles.link,
              busy !== null && styles.disabled,
              pressed && styles.pressed,
            ]}
            onPress={() => onBack('cancelled')}
            disabled={busy !== null}
            accessibilityRole="button"
          >
            <Text style={styles.linkText}>{t('auth.loginCode.back')}</Text>
          </Pressable>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.background },
  flex: { flex: 1 },
  scroll: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.xl,
    gap: spacing.md,
  },
  title: {
    fontSize: 24,
    fontWeight: '700',
    color: colors.textPrimary,
    textAlign: 'center',
  },
  body: { fontSize: 16, color: colors.textSecondary, textAlign: 'center' },
  field: { gap: spacing.xs },
  label: { fontSize: 14, fontWeight: '600', color: colors.textPrimary },
  input: {
    minHeight: inputHeight,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    fontSize: 24,
    letterSpacing: 8,
    textAlign: 'center',
    color: colors.textPrimary,
    backgroundColor: colors.background,
  },
  inputFocused: { borderColor: colors.slate },
  inputError: { borderColor: colors.danger },
  errorText: { fontSize: 14, color: colors.danger },
  infoText: { fontSize: 14, color: colors.textSecondary },
  submit: {
    flexDirection: 'row',
    gap: spacing.sm,
    height: buttonHeight,
    borderRadius: radius.md,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  submitText: { color: colors.slateText, fontSize: 17, fontWeight: '700' },
  disabled: { opacity: 0.5 },
  pressed: { opacity: 0.85 },
  link: { minHeight: minTouchTarget, alignItems: 'center', justifyContent: 'center' },
  linkText: { fontSize: 15, fontWeight: '600', color: colors.accent },
});
