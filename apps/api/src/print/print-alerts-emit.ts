import { randomUUID } from 'node:crypto';
import type { Server } from 'socket.io';
import { PrintAlertsChangedPayloadSchema, type UserRole } from '@restoran-pos/shared-types';
import { emitToRole } from '../realtime/emit.js';

/** ADR-004 Amd15 K4 — only these roles see the lost-ticket alert. */
const ALERT_ROLES: readonly UserRole[] = ['admin', 'cashier'];

/**
 * ADR-004 Amd15 K7 — tell every open admin/cashier screen of the tenant that
 * the alert list changed. Invalidate-only (base meta, no order data), sent to
 * the existing handshake role rooms; fire-and-forget through `emitToRole`
 * (ADR-010 Amd K4) so it can never fail the caller's response. `io`
 * undefined (tests / io-less app) → no-op.
 */
export function emitPrintAlertsChanged(io: Server | undefined, tenantId: string): void {
  if (io === undefined) return;
  const payload = {
    event_id: randomUUID(),
    tenant_id: tenantId,
    emitted_at: new Date().toISOString(),
  };
  for (const role of ALERT_ROLES) {
    emitToRole(
      {
        io,
        eventName: 'print_alerts.changed',
        payloadSchema: PrintAlertsChangedPayloadSchema,
      },
      tenantId,
      role,
      payload,
    );
  }
}
