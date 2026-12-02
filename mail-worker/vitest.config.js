import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

export default defineWorkersConfig({
	test: {
		poolOptions: {
			workers: {
				main: './src/index.js',
				// Run against local workerd without loading deployment bindings or secrets.
				miniflare: { compatibilityDate: '2025-03-10' },
			},
		},
	},
});
