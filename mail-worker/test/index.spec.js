import { SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import emailUtils from '../src/utils/email-utils.js';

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
