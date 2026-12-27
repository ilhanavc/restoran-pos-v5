import { resolveDeliveryConfig, type DeliveryConfig } from './config.js';

/** ADR-067 K12.1 — opens the door for the platforms, or leaves it closed (404). Never throws. */
export function startDelivery(deps: {
  env: Record<string, string | undefined>;
  logger: { info(msg: string): void; error(msg: string): void };
  captureError: (err: Error) => unknown;
}): DeliveryConfig | null {
  const resolved = resolveDeliveryConfig(deps.env);
  if (resolved.state === 'off') return null;
  if (resolved.state === 'invalid') {
    for (const problem of resolved.problems) {
      const message = `[delivery] ${problem} — platform siparişleri kapalı, restoranlar etkilenmez (ADR-067 K12)`;
      deps.logger.error(message);
      deps.captureError(new Error(message));
    }
    return null;
  }
  const open = [resolved.config.yemeksepeti && 'yemeksepeti', resolved.config.trendyolGo && 'trendyol_go'].filter(Boolean);
  deps.logger.info(`[delivery] açık: ${open.join(', ')}`);
  return resolved.config;
}
