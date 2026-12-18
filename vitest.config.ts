import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.spec.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/*.e2e-spec.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'text-summary', 'json-summary', 'lcov'],
      // Domain logic (NFR6: at least 70% line coverage, enforced below).
      include: [
        'src/shared/money.ts',
        'src/modules/payment-processing/payment-state-machine.ts',
        'src/modules/payment-processing/payment-orchestrator.ts',
        'src/modules/payment-processing/payment-recovery.service.ts',
        'src/modules/fees/fee-policy.ts',
        'src/modules/fraud/fraud-rules.ts',
        'src/modules/reconciliation/reconciliation.ts',
        'src/modules/notifications/notification-templates.ts',
        'src/modules/biller-integration/**/*.ts',
        'src/ledger/ledger.service.ts',
        'src/accounts/accounts.service.ts',
        'src/wallets/wallets.service.ts',
        'src/topups/topups.service.ts',
      ],
      exclude: ['**/*.spec.ts'],
      thresholds: { lines: 70 },
    },
  },
});
