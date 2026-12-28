import { SELF } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import proxyService from '../src/service/proxy-service.js';
import emailUtils from '../src/utils/email-utils.js';
import jwtUtils from '../src/utils/jwt-utils.js';

describe('mail list preview', () => {
	it('keeps readable text and omits non-content elements', () => {
		const html = '<head><title>Hidden</title></head><p>你好&nbsp;Mail &amp; &#x1F4E7;</p>' +
			'<script>ignore</script><p>第二段</p>';

		expect(emailUtils.htmlToListText(html)).toBe('你好 Mail & 📧 第二段');
	});

	it('returns an empty preview for an absent body', () => {
		expect(emailUtils.htmlToListText(null)).toBe('');
	});
});

describe('mail Worker', () => {
	it('rejects an image proxy request without a signature', async () => {
		const response = await SELF.fetch('https://example.test/proxy');

		expect(response.status).toBe(403);
	});
});

describe('signed image proxy', () => {
	const env = { jwt_secret: 'image-proxy-test-key' };
	const source = 'https://images.example.test/picture.png';

	afterEach(() => vi.restoreAllMocks());

	async function signedParams() {
		const key = await proxyService.signingKey(env);
		const exp = String(Math.floor(Date.now() / 1000) + 60);
		const path = await proxyService.toProxyPath(source, exp, key);
		return new URL(path, 'https://example.test').searchParams;
	}

	it('negotiates an image response from hosts that require client headers', async () => {
		const bytes = new Uint8Array([137, 80, 78, 71]);
		const fetchOrigin = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
			const headers = new Headers(options.headers);
			if (headers.get('User-Agent')?.includes('Chrome/') && headers.get('Accept')?.startsWith('image/')) {
				return new Response(bytes, { headers: { 'Content-Type': 'image/png' } });
			}
			return new Response('Forbidden', { status: 403 });
		});

		const response = await proxyService.fetchImage(env, await signedParams());

		expect(fetchOrigin).toHaveBeenCalledExactlyOnceWith(source, expect.objectContaining({ redirect: 'manual' }));
		expect(response.status).toBe(200);
		expect(response.headers.get('Content-Type')).toBe('image/png');
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
	});

	it('keeps upstream rejection bodies out of the proxy response', async () => {
		vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('<html>Forbidden</html>', {
			status: 403,
			headers: { 'Content-Type': 'text/html' },
		}));

		const response = await proxyService.fetchImage(env, await signedParams());

		expect(response.status).toBe(502);
		expect(await response.text()).toBe('');
	});
});

it('reports a missing JWT configuration before creating a login token', async () => {
	await expect(jwtUtils.generateToken({ env: {} }, {})).rejects.toThrow('JWT secret is not configured');
	expect(await jwtUtils.verifyToken({ env: {} }, null)).toBeNull();
});
