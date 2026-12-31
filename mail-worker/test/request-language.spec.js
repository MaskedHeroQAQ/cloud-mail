import { createExecutionContext } from 'cloudflare:test';
import { expect, it } from 'vitest';
import constant from '../src/const/constant.js';
import worker from '../src/index.js';

it('keeps concurrent login validation errors in their own request language', async () => {
	const delayedRequestStarted = Promise.withResolvers();
	const releaseDelayedRequest = Promise.withResolvers();
	const settings = () => ({ version: constant.SETTING_VERSION, emailPrefixFilter: '' });
	const bindings = { domain: ['example.test'] };

	function login(language, kv) {
		return worker.fetch(new Request('https://example.test/api/login', {
			method: 'POST',
			headers: { 'accept-language': language, 'content-type': 'application/json' },
			body: '{}',
		}), { ...bindings, kv }, createExecutionContext());
	}

	const chinese = login('zh-Hans', {
		async get() {
			delayedRequestStarted.resolve();
			await releaseDelayedRequest.promise;
			return settings();
		},
	});
	await delayedRequestStarted.promise;

	try {
		const english = await login('en-US', { get: async () => settings() });
		expect(await english.json()).toMatchObject({ message: 'Email and password cannot be empty' });
	} finally {
		releaseDelayedRequest.resolve();
	}
	expect(await (await chinese).json()).toMatchObject({ message: '邮箱和密码不能为空' });
});
