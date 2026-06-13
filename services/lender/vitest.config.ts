import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'service-lender',
    include: ['test/**/*.spec.ts'],
    environment: 'node',
  },
});
