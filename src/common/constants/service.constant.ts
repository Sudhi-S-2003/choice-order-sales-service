/**
 * Identity on every log line. The version is the released image's (APP_VERSION, set at build from the tag), 'dev' when
 * run from source; the status and health routes never show the version.
 */
export const SERVICE_METADATA = {
  name: 'order-sales-service',
  port: 4003,
  version: process.env.APP_VERSION?.trim() || 'dev',
} as const;
