import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.spec.ts'],
    coverage: {
      provider: 'v8',
      include: [
        'src/shared/**/*.ts',
        'src/accounts/**/*.service.ts',
        'src/wallets/**/*.service.ts',
        'src/topups/**/*.service.ts',
        'src/ledger/**/*.service.ts',
        'src/modules/fees/**/*.ts',
        'src/modules/fraud/**/*.ts',
        'src/modules/biller-catalog/**/*.ts',
        'src/modules/biller-integration/**/*.ts',
        'src/modules/notifications/**/*.ts',
        'src/modules/reconciliation/**/*.ts',
        'src/modules/events/**/*.ts',
        'src/modules/payment-processing/payment-state-machine.ts',
        'src/modules/payment-processing/idempotency.helper.ts',
        'src/modules/payment-processing/retry-unknown.command.ts',
        'src/modules/payment-processing/payment-orchestrator.ts',
        'src/modules/payment-processing/payment-recovery.service.ts',
      ],
      exclude: ['**/*.spec.ts', '**/*.module.ts'],
      thresholds: {
        lines: 70,
        statements: 70,
        functions: 70,
      },
    },
  },
});
