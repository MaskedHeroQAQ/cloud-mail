import { env, SELF } from 'cloudflare:test';
import { expect, it } from 'vitest';
import constant from '../src/const/constant.js';
import kvConst from '../src/const/kv-const.js';
import { legacySchemaCheck, schemaCheck } from '../src/init/schema-check.mjs';

it('initializes once, preserves existing mail, and retries a failed schema upgrade', async () => {
	const db = env.db;
	const kv = env.kv;
	const config = async () => (await SELF.fetch('https://example.test/api/setting/websiteConfig', {
		headers: { Authorization: 'public' },
	})).json();
	const count = sql => db.prepare(sql).first('n');
	const markLegacy = async () => {
		const settings = await kv.get(kvConst.SETTING, 'json');
		delete settings.version;
		await kv.put(kvConst.SETTING, JSON.stringify(settings));
	};

	const first = await Promise.all([config(), config(), config(), config()]);
	expect(first.map(response => response.code)).toEqual([200, 200, 200, 200]);
	expect(await count('SELECT count(*) AS n FROM user')).toBe(1);
	expect(await count('SELECT count(*) AS n FROM account JOIN user USING (user_id)')).toBe(1);

	await db.prepare('UPDATE setting SET title = ?, auto_refresh = 2').bind('Existing title').run();
	await db.prepare('INSERT INTO email(user_id, account_id, subject, content, unread) VALUES (1, 1, ?, ?, 0)')
		.bind('Existing subject', 'Existing body').run();
	const oldEmail = await db.prepare('SELECT * FROM email').first();
	const oldUser = await db.prepare('SELECT * FROM user').first();
	const oldAccount = await db.prepare('SELECT * FROM account').first();

	await db.prepare('DROP INDEX idx_user_email_unique_nocase').run();
	await db.prepare('CREATE UNIQUE INDEX idx_user_email_nocase ON user(email COLLATE NOCASE)').run();
	await markLegacy();
	expect((await config()).data.title).toBe('Existing title');
	expect(await count("SELECT count(*) AS n FROM pragma_index_list('user') WHERE [unique] = 1")).toBe(1);

	await db.prepare('UPDATE setting SET auto_refresh = 0').run();
	await markLegacy();
	expect((await config()).data.autoRefresh).toBe(1);

	await db.prepare('DROP INDEX idx_user_email_nocase').run();
	await db.prepare("INSERT INTO user(email, password, salt) VALUES ('ADMIN@example.test', 'fixture', 'fixture')").run();
	await markLegacy();
	expect((await config()).code).not.toBe(200);
	expect((await kv.get(kvConst.SETTING, 'json')).version).toBeUndefined();
	expect(await count('SELECT count(*) AS n FROM user')).toBe(2);
	expect(await count("SELECT count(*) AS n FROM pragma_index_list('user') WHERE [unique] = 1")).toBe(0);

	// Correct the synthetic collision without removing either fixture, then retry.
	await db.prepare("UPDATE user SET email = 'second@example.test' WHERE email = 'ADMIN@example.test' COLLATE BINARY").run();
	expect((await config()).data.title).toBe('Existing title');
	expect((await kv.get(kvConst.SETTING, 'json')).version).toBe(constant.SETTING_VERSION);
	expect(await count("SELECT count(*) AS n FROM pragma_index_list('user') WHERE [unique] = 1")).toBe(1);
	expect(await db.prepare('SELECT * FROM email').first()).toEqual(oldEmail);
	expect(await db.prepare('SELECT * FROM user WHERE user_id = 1').first()).toEqual(oldUser);
	expect(await db.prepare('SELECT * FROM account').first()).toEqual(oldAccount);
});

it('completes a partial 3.7 folder migration without deleting or enabling cleanup for existing mail', async () => {
	const db = env.db;
	const config = async () => (await SELF.fetch('https://example.test/api/setting/websiteConfig', {
		headers: { Authorization: 'public' },
	})).json();
	expect((await config()).code).toBe(200);
	await db.batch([
		db.prepare("INSERT INTO email(user_id, account_id, type, subject, content, unread, send_email, recipient) VALUES (1,1,1,'Legacy','Keep me',0,'admin@example.test','[\"recipient@example.test\"]')"),
		db.prepare('DROP TABLE folder'),
		db.prepare('ALTER TABLE setting DROP COLUMN trash_clean_days'),
	]);
	expect(await db.prepare(legacySchemaCheck).first('ready')).toBe(1);
	expect(await db.prepare(schemaCheck).first('ready')).toBe(0);
	const cached = await env.kv.get(kvConst.SETTING, 'json');
	await env.kv.put(kvConst.SETTING, JSON.stringify({ ...cached, version: 300 }));
	try {
		expect((await config()).code).toBe(200);
		expect(await db.prepare('SELECT count(*) AS n FROM folder').first('n')).toBe(0);
		expect(await db.prepare('SELECT trash_clean_days FROM setting').first('trash_clean_days')).toBe(0);
		expect(await db.prepare("SELECT subject, content, unread, sender_email, to_email FROM email WHERE subject='Legacy'").first())
			.toMatchObject({ subject: 'Legacy', content: 'Keep me', unread: 1, sender_email: 'admin@example.test', to_email: 'recipient@example.test' });
		expect((await env.kv.get(kvConst.SETTING, 'json')).version).toBe(constant.SETTING_VERSION);
	} finally {
		await db.prepare("DELETE FROM email WHERE subject='Legacy'").run();
	}
});
