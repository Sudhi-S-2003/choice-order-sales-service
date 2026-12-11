/**
 * Permission codes enforced by order-sales-service.
 * Codes are a subset of the master registry in auth-staff-service
 * (src/common/constants/permissions.constant.ts) and must never diverge from it.
 */

export const PERMISSIONS = {
  // Parked Kafka events (0.2.0 F8, N1): read with the settings' view, replayed or dismissed with their manage
  PARKED_EVENTS_VIEW: 'admin:settings:view',
  PARKED_EVENTS_MANAGE: 'admin:settings:manage',
  ORDER_CREATE: 'order:create',
  ORDER_READ: 'order:read',
  ORDER_UPDATE: 'order:update',
  ORDER_CANCEL: 'order:cancel',
  ORDER_CREDIT_OVERRIDE: 'order:credit_override',
  // Read-only list of the supervisor's credit allowances (release 0.1.0, S2): the MD. order:credit_override reads and manages them
  ORDER_CREDIT_ALLOWANCE_VIEW: 'order:credit_allowance_view',
  ORDER_COUNTER_SALE: 'order:counter_sale',
  // Claim tags on invoiced sales and the supplier prefill (release 0.1.0 A10): billing and the supervisor
  ORDER_CLAIM_TAG: 'order:claim_tag',
  INVENTORY_PICK_VERIFY: 'inventory:pick_verify',
  DISPATCH_GATE_CHECK: 'dispatch:gate_check',
  PRICING_VIEW: 'pricing:view',
  PRICING_APPROVE: 'pricing:approve',
  PRICING_COST_VIEW: 'pricing:cost_view',
  ADMIN_RULES_MANAGE: 'admin:rules:manage',
  STAFF_HANDOVER: 'staff:handover',
  HANDOVER_FORCE: 'staff:handover_force', // The supervisor forcing a handover: the receiver need not be the caller
  // The supervisor's Tally console: bringing a sale entered only in Tally into the app (POST /orders/tally-bring-in)
  TALLY_MANAGE: 'tally:manage',
} as const;

export type PermissionCode = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];
