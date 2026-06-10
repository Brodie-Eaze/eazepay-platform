import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'service-notification',
    include: ['test/**/*.spec.ts'],
    environment: 'node',
  },
});
