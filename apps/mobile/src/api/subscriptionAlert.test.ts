import { describe, expect, it } from 'vitest';
import { ApiError } from './errors';
import {
  SUBSCRIPTION_ALERT_THROTTLE_MS,
  SubscriptionAlertGate,
} from './subscriptionAlert';

describe('SubscriptionAlertGate (ADR-053 PR-5b)', () => {
  it('SUBSCRIPTION_LOCKED → the locked alert keys', () => {
    const gate = new SubscriptionAlertGate();
    expect(gate.decide(new ApiError('SUBSCRIPTION_LOCKED'), 0)).toEqual({
      code: 'SUBSCRIPTION_LOCKED',
      titleKey: 'subscription.lockedTitle',
      messageKey: 'subscription.lockedMessage',
    });
  });

  it('TRIAL_RATE_LIMITED → the rate-limit alert keys', () => {
    const gate = new SubscriptionAlertGate();
    expect(gate.decide(new ApiError('TRIAL_RATE_LIMITED'), 0)?.messageKey).toBe(
      'subscription.rateLimitedMessage',
    );
  });

  it('any other error (ApiError or not) → no alert', () => {
    const gate = new SubscriptionAlertGate();
    expect(gate.decide(new ApiError('ORDER_HAS_PAYMENTS'), 0)).toBeNull();
    expect(gate.decide(new Error('network'), 0)).toBeNull();
    expect(gate.decide('SUBSCRIPTION_LOCKED', 0)).toBeNull();
  });

  it('a burst of refused writes shows the alert once per window; the two alerts are throttled separately', () => {
    const gate = new SubscriptionAlertGate();
    const locked = new ApiError('SUBSCRIPTION_LOCKED');
    expect(gate.decide(locked, 0)).not.toBeNull();
    expect(gate.decide(locked, 1_000)).toBeNull();
    expect(gate.decide(new ApiError('TRIAL_RATE_LIMITED'), 1_000)).not.toBeNull();
    expect(gate.decide(locked, SUBSCRIPTION_ALERT_THROTTLE_MS - 1)).toBeNull();
    expect(gate.decide(locked, SUBSCRIPTION_ALERT_THROTTLE_MS)).not.toBeNull();
  });
});
