import { Controller, Get, Header, Module } from '@nestjs/common';

export const OPENAPI_DOCUMENT = {
  openapi: '3.1.0',
  info: {
    title: 'PayLink API',
    version: '1.0.0',
    description:
      'Egyptian fintech bill-payment & double-entry wallet backend (Phase 2). All amounts are integer piasters (BIGINT).',
  },
  servers: [{ url: 'http://localhost:3000', description: 'Local Docker Compose' }],
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
    },
  },
  paths: {
    '/health': { get: { tags: ['System'], summary: 'Service health check', responses: { '200': { description: 'OK' } } } },
    '/auth/register': { post: { tags: ['Accounts'], summary: 'Register customer account (BASIC)', responses: { '201': { description: 'Account created with JWT' } } } },
    '/auth/login': { post: { tags: ['Accounts'], summary: 'Login and obtain JWT token', responses: { '200': { description: 'JWT issued' } } } },
    '/auth/me': { get: { tags: ['Accounts'], security: [{ bearerAuth: [] }], summary: 'Get authenticated profile', responses: { '200': { description: 'Profile' } } } },
    '/accounts/{id}/verify': { patch: { tags: ['Accounts'], security: [{ bearerAuth: [] }], summary: 'Upgrade account to VERIFIED (ADMIN)', responses: { '200': { description: 'Verified' } } } },
    '/accounts/{id}/block': { post: { tags: ['Support'], security: [{ bearerAuth: [] }], summary: 'Block account (SUPPORT/ADMIN)', responses: { '200': { description: 'Blocked' } } } },
    '/accounts/{id}/unblock': { post: { tags: ['Support'], security: [{ bearerAuth: [] }], summary: 'Unblock account (SUPPORT/ADMIN)', responses: { '200': { description: 'Unblocked' } } } },
    '/wallets/me': { get: { tags: ['Wallets'], security: [{ bearerAuth: [] }], summary: 'Get available and held wallet balances', responses: { '200': { description: 'Balance snapshot' } } } },
    '/wallets/me/history': { get: { tags: ['Wallets'], security: [{ bearerAuth: [] }], summary: 'List wallet ledger entries', responses: { '200': { description: 'Ledger history' } } } },
    '/topups': { post: { tags: ['Wallets'], security: [{ bearerAuth: [] }], summary: 'Top up wallet via CARD or AGENT_CASH', responses: { '201': { description: 'Top-up completed' } } } },
    '/billers': {
      get: { tags: ['Catalog'], summary: 'List active billers and required input fields', responses: { '200': { description: 'Active billers' } } },
      post: { tags: ['Catalog'], security: [{ bearerAuth: [] }], summary: 'Add biller (ADMIN)', responses: { '201': { description: 'Created' } } },
    },
    '/billers/all': { get: { tags: ['Catalog'], security: [{ bearerAuth: [] }], summary: 'List all billers including inactive (ADMIN)', responses: { '200': { description: 'All billers' } } } },
    '/billers/{code}': { patch: { tags: ['Catalog'], security: [{ bearerAuth: [] }], summary: 'Update or disable biller (ADMIN)', responses: { '200': { description: 'Updated' } } } },
    '/billers/{code}/services': { post: { tags: ['Catalog'], security: [{ bearerAuth: [] }], summary: 'Add service to biller (ADMIN)', responses: { '201': { description: 'Service created' } } } },
    '/billers/{code}/services/{serviceCode}': { patch: { tags: ['Catalog'], security: [{ bearerAuth: [] }], summary: 'Update or disable biller service (ADMIN)', responses: { '200': { description: 'Updated' } } } },
    '/bill-inquiry': { post: { tags: ['Payments'], summary: 'Inquire bill amount with fee and total quote', responses: { '200': { description: 'Quote' } } } },
    '/payments': {
      post: {
        tags: ['Payments'],
        summary: 'Pay a bill (Idempotency-Key required)',
        parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'Completed or idempotent replay' },
          '202': { description: 'Accepted (Unknown / async pending)' },
          '409': { description: 'Idempotency payload conflict' },
          '422': { description: 'Rejected or Failed/Refunded' },
        },
      },
    },
    '/payments/callbacks/{billerCode}': { post: { tags: ['Payments'], summary: 'Receive async biller callback (TopUpNet)', responses: { '200': { description: 'APPLIED or IGNORED_DUPLICATE' } } } },
    '/payments/{reference}': { get: { tags: ['Payments'], summary: 'Search payment by reference with state history', responses: { '200': { description: 'Payment + history' } } } },
    '/payments/{id}/refund-requests': { post: { tags: ['Refunds'], security: [{ bearerAuth: [] }], summary: 'Request refund of Completed payment', responses: { '201': { description: 'RefundRequest created' } } } },
    '/refund-requests/{id}/approve': { post: { tags: ['Refunds'], security: [{ bearerAuth: [] }], summary: 'Approve refund request (SUPPORT/ADMIN)', responses: { '200': { description: 'Approved' } } } },
    '/refund-requests/{id}/reject': { post: { tags: ['Refunds'], security: [{ bearerAuth: [] }], summary: 'Reject refund request (SUPPORT/ADMIN)', responses: { '200': { description: 'Rejected' } } } },
    '/admin/configs': { get: { tags: ['Admin'], security: [{ bearerAuth: [] }], summary: 'List all system_configs entries (ADMIN)', responses: { '200': { description: 'Configs' } } } },
    '/admin/configs/{key}': { patch: { tags: ['Admin'], security: [{ bearerAuth: [] }], summary: 'Update fee/limit/promo config without redeploy (ADMIN)', responses: { '200': { description: 'Updated config' } } } },
    '/admin/audit-logs': { get: { tags: ['Admin'], security: [{ bearerAuth: [] }], summary: 'List append-only audit logs (ADMIN/FINANCE)', responses: { '200': { description: 'Audit logs' } } } },
    '/admin/reports/daily-totals': { get: { tags: ['Admin'], security: [{ bearerAuth: [] }], summary: 'Daily volume, fees, and commissions (ADMIN/FINANCE)', responses: { '200': { description: 'Daily totals' } } } },
    '/reconciliation/import': { post: { tags: ['Reconciliation'], security: [{ bearerAuth: [] }], summary: 'Import settlement file and compute differences (FINANCE/ADMIN)', responses: { '201': { description: 'Reconciliation report' } } } },
    '/reconciliation/reports/{fileId}': { get: { tags: ['Reconciliation'], security: [{ bearerAuth: [] }], summary: 'Get reconciliation report by file ID', responses: { '200': { description: 'Report' } } } },
    '/reconciliation/daily': { get: { tags: ['Reconciliation'], security: [{ bearerAuth: [] }], summary: 'Get daily aggregated reconciliation report (FINANCE/ADMIN)', responses: { '200': { description: 'Daily reconciliation report' } } } },
    '/notifications': { get: { tags: ['Notifications'], summary: 'List notifications and retry status', responses: { '200': { description: 'Notifications' } } } },
    '/notifications/retry': { post: { tags: ['Notifications'], summary: 'Trigger retryPending for failed notifications', responses: { '200': { description: 'Retry summary' } } } },
  },
} as const;

@Controller()
export class OpenApiController {
  @Get('openapi.json')
  getJson() {
    return OPENAPI_DOCUMENT;
  }

  @Get('docs')
  @Header('Content-Type', 'text/html; charset=utf-8')
  getDocs(): string {
    const endpointRows = Object.entries(OPENAPI_DOCUMENT.paths)
      .flatMap(([path, methods]) =>
        Object.entries(methods).map(
          ([method, meta]) =>
            `<tr><td><strong>${method.toUpperCase()}</strong></td><td><code>${path}</code></td><td>${(meta as { summary?: string }).summary ?? ''}</td></tr>`,
        ),
      )
      .join('\n');
    return `<!doctype html><html><head><title>PayLink API Docs</title><style>body{font-family:system-ui,sans-serif;max-width:960px;margin:2rem auto;padding:0 1rem}table{width:100%;border-collapse:collapse}th,td{border:1px solid #ddd;padding:8px;text-align:left}code{background:#f4f4f4;padding:2px 4px;border-radius:3px}</style></head><body><h1>PayLink API v${OPENAPI_DOCUMENT.info.version}</h1><p>${OPENAPI_DOCUMENT.info.description}</p><p>Raw OpenAPI 3.1 JSON: <a href="/openapi.json">/openapi.json</a></p><table><thead><tr><th>Method</th><th>Path</th><th>Summary</th></tr></thead><tbody>${endpointRows}</tbody></table></body></html>`;
  }
}

@Module({
  controllers: [OpenApiController],
})
export class OpenApiModule {}
