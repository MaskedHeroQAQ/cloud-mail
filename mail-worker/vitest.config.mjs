import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { randomUUID } from 'node:crypto';

export default defineConfig({
	plugins: [cloudflareTest({
		main: './src/index.js',
		miniflare: {
			compatibilityDate: '2025-06-04',
			compatibilityFlags: ['nodejs_als'],
			d1Databases: ['db'],
			kvNamespaces: ['kv'],
			bindings: {
				domain: ['example.test'],
				admin: 'admin@example.test',
				password: randomUUID(),
				jwt_secret: randomUUID(),
			},
		},
	})],
});
