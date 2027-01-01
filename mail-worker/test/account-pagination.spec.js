import { env, SELF } from 'cloudflare:test';
import { expect, it } from 'vitest';

it('paginates only secondary mailboxes and accepts legacy page zero', async () => {
	const base = 'https://example.test/api/';
	const init = await SELF.fetch(base + 'setting/websiteConfig');
	expect((await init.json()).code).toBe(200);
	const primary = 'admin@example.test';
	const login = await SELF.fetch(base + 'login', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ email: primary, password: env.password }),
	});
	const auth = await login.json();
	expect(auth.code).toBe(200);
	const id = await env.db.prepare('SELECT user_id FROM user WHERE email = ?').bind(primary).first('user_id');
	const secondary = ['a@example.test', 'b@example.test', 'c@example.test'];
	await env.db.batch(secondary.map(email =>
		env.db.prepare('INSERT INTO account (user_id, email) VALUES (?, ?)').bind(id, email)
	));

	async function page(num) {
		const response = await SELF.fetch(base + `user/allAccount?userId=${id}&num=${num}&size=2`, {
			headers: { Authorization: auth.data.token },
		});
		const data = await response.json();
		expect(data.code).toBe(200);
		return { emails: data.data.list.map(row => row.email), total: data.data.total };
	}
	expect(await page(0)).toEqual({ emails: secondary.slice(0, 2), total: 3 });
	expect(await page(1)).toEqual({ emails: secondary.slice(0, 2), total: 3 });
	expect(await page(2)).toEqual({ emails: secondary.slice(2), total: 3 });
	expect(await page(3)).toEqual({ emails: [], total: 3 });
});
