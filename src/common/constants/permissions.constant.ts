/**
 * Permission codes enforced by order-sales-service.
 * Codes are a subset of the master registry in auth-staff-service
 * (src/common/constants/permissions.constant.ts) and must never diverge from it.
 */

export const PERMISSIONS = {
  ORDER_CREATE: 'order:create',
  ORDER_READ: 'order:read',
  ORDER_UPDATE: 'order:update',
  ORDER_CANCEL: 'order:cancel',
  ORDER_CREDIT_OVERRIDE: 'order:credit_override',
  ORDER_COUNTER_SALE: 'order:counter_sale',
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
