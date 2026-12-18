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
        'src/accounts/**/*.service.ts',
        'src/wallets/**/*.service.ts',
        'src/topups/**/*.service.ts',
        'src/ledger/**/*.service.ts',
      ],
      exclude: ['**/*.spec.ts'],
    },
  },
});