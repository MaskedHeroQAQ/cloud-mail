// Run with: pnpm exec vitest run test/mail-flow.spec.js
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import { emailConst, settingConst, userConst } from '../src/const/entity-const.js';
import kvConst from '../src/const/kv-const.js';
import r2Service from '../src/service/r2-service.js';

it('receives MIME into the signed-in mailbox and handles simulated outbound acceptance and rejection', async () => {
	const mailbox = 'admin@example.test';
	const recipient = 'recipient@delivery.test';
	const providerID = 'isolated-delivery-1';
	const providerError = 'Isolated transport rejected the message';
	const requests = [];
	let rejectOutbound = false;
	const network = vi.fn(async (resource, options) => {
		const request = new Request(resource, options);
		if (request.url !== 'https://api.resend.com/emails' || request.method !== 'POST') {
			throw new Error('Unexpected network destination in isolated test');
		}
		requests.push(await request.json());
		return rejectOutbound
			? Response.json({ name: 'validation_error', message: providerError }, { status: 422 })
			: Response.json({ id: providerID });
	});
	vi.stubGlobal('fetch', network);

	let token = 'public';
	async function api(path, body, method = body === undefined ? 'GET' : 'POST') {
		const ctx = createExecutionContext();
		const req = new Request('https://cloud-mail.example.test/api/' + path, {
			method,
			headers: {
				Authorization: token,
				'Content-Type': 'application/json',
				'CF-Connecting-IP': '192.0.2.10',
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		const res = await worker.fetch(req, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(200);
		return res.json();
	}

	const binary = Uint8Array.of(0, 0xff, 0x80, 0xc3, 0x28, 0xfe);
	const encoder = new TextEncoder();

	async function deliver(to, withAttachment = false, raw) {
		const mime = [
			'From: Fixture Sender <author@sender.test>',
			'To: ' + to,
			'Subject: =?UTF-8?Q?=E9=9A=94=E7=A6=BB=E6=94=B6=E4=BB=B6?=',
			'Message-ID: <isolation-1@sender.test>',
			'MIME-Version: 1.0',
			'Content-Type: multipart/alternative; boundary="isolated-mime"',
			'',
			'--isolated-mime',
			'Content-Type: text/plain; charset=UTF-8',
			'',
			'Isolated plain body 跨块📧',
			'--isolated-mime',
			'Content-Type: text/html; charset=UTF-8',
			'',
			'<p>Isolated HTML body</p><img src="https://images.example.test/picture.png">',
			...(withAttachment ? [
				'--isolated-mime',
				'Content-Type: application/octet-stream; name="fixture.bin"',
				'Content-Disposition: attachment; filename="fixture.bin"',
				'Content-Transfer-Encoding: binary',
				'',
				'<fixture-binary-bytes>',
			] : []),
			'--isolated-mime--',
			'',
		].join('\r\n');
		raw ??= new ReadableStream({
			start(controller) {
				const [start, end] = mime.split('<fixture-binary-bytes>');
				const prefix = encoder.encode(start);
				const split = encoder.encode(start.slice(0, start.indexOf('跨块📧'))).length + 1;
				controller.enqueue(prefix.slice(0, split));
				controller.enqueue(prefix.slice(split, split + 1));
				controller.enqueue(prefix.slice(split + 1));
				if (withAttachment) {
					controller.enqueue(binary.slice(0, 4));
					controller.enqueue(binary.slice(4));
					controller.enqueue(encoder.encode(end));
				}
				controller.close();
			},
		});
		const ctx = createExecutionContext();
		const setReject = vi.fn();
		const forward = vi.fn(() => { throw new Error('External forwarding is disabled in this test'); });
		await worker.email({
			from: 'bounce@sender.test',
			to,
			raw,
			setReject,
			forward,
		}, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(forward).not.toHaveBeenCalled();
		return setReject;
	}

	try {
		expect(env.domain).toEqual(['example.test']);
		expect(env.admin).toBe(mailbox);
		expect(env.email).toBeUndefined();
		expect((await api('setting/websiteConfig')).code).toBe(200);
		await env.db.prepare(`
			UPDATE setting SET receive = ?, send = ?, login_verify = ?, no_recipient = ?,
				ai_code = ?, resend_tokens = ?
		`).bind(
			settingConst.receive.OPEN, settingConst.send.OPEN, settingConst.loginVerify.CLOSE,
			settingConst.noRecipient.CLOSE, settingConst.aiCode.CLOSE,
			JSON.stringify({ 'example.test': crypto.randomUUID() }),
		).run();
		await env.kv.delete(kvConst.SETTING);

		const login = await api('login', { email: mailbox, password: env.password });
		expect(login.code, login.message).toBe(200);
		expect(login.data.token).toBeTruthy();
		token = login.data.token;
		const accounts = await api('account/list?size=10');
		expect(accounts.code, accounts.message).toBe(200);
		const accountId = accounts.data.find(account => account.email === mailbox)?.accountId;
		expect(accountId).toBeGreaterThan(0);
		const folder = type => api('email/list?accountId=' + accountId + '&type=' + type + '&allReceive=0');

		expect(await deliver(mailbox)).not.toHaveBeenCalled();
		expect(await deliver('missing@example.test')).toHaveBeenCalledWith('Recipient not found');
		const inbox = await folder(emailConst.type.RECEIVE);
		expect(inbox.code).toBe(200);
		expect(inbox.data.total).toBe(1);
		expect(inbox.data.list[0]).toMatchObject({
			subject: '隔离收件', sendEmail: 'author@sender.test',
			toEmail: mailbox, summary: expect.stringContaining('Isolated HTML body'), status: emailConst.status.RECEIVE,
		});
		const emailId = inbox.data.list[0].emailId;
		expect(inbox.data.list[0]).not.toHaveProperty('content');
		expect(inbox.data.list[0]).not.toHaveProperty('text');
		const detail = await api('email/message?emailId=' + emailId);
		expect(detail.code).toBe(200);
		expect(detail.data).toMatchObject({ accountId, senderEmail: 'bounce@sender.test' });
		expect(detail.data.text).toContain('Isolated plain body 跨块📧');
		expect(detail.data.content).toContain('<p>Isolated HTML body</p>');
		expect(detail.data.content).toMatch(/src="\/proxy\?[^"]+sig=/);
		await env.db.prepare('UPDATE email SET summary = NULL WHERE email_id = ?').bind(emailId).run();
		const found = await api('email/list?accountId=' + accountId +
			'&type=' + emailConst.type.RECEIVE + '&allReceive=0&searchType=content&text=Isolated%20plain%20body');
		expect(found.data.total).toBe(1);
		expect(found.data.list[0].summary).toContain('Isolated HTML body');
		const stored = await env.db.prepare('SELECT summary, content FROM email WHERE email_id = ?').bind(emailId).first();
		expect(stored.summary).toBe(found.data.list[0].summary);
		expect(stored.content).toContain('https://images.example.test/picture.png');
		const received = await env.db.prepare('SELECT account_id, subject, status FROM email WHERE email_id = ?')
			.bind(inbox.data.list[0].emailId).first();
		expect(received).toEqual({ account_id: accountId, subject: '隔离收件', status: emailConst.status.RECEIVE });

		const send = {
			accountId, name: 'Fixture Sender', receiveEmail: [recipient],
			ccEmail: ['cc@delivery.test'], bccEmail: ['bcc@delivery.test'],
			subject: 'Isolated outbound', text: 'Isolated outbound text', content: '<p>Isolated outbound HTML</p>',
		};
		const accepted = await api('email/send', send);
		expect(accepted.code, accepted.message).toBe(200);
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({
			from: 'Fixture Sender <' + mailbox + '>', to: [recipient], cc: send.ccEmail, bcc: send.bccEmail,
			subject: send.subject, text: send.text, html: send.content,
		});

		rejectOutbound = true;
		const denied = await api('email/send', { ...send, subject: 'Rejected outbound' });
		expect(denied.code).toBe(501);
		expect(denied.message).toBe(providerError);
		expect(requests.map(request => request.subject)).toEqual([send.subject, 'Rejected outbound']);
		expect(network).toHaveBeenCalledTimes(2);

		const sent = await folder(emailConst.type.SEND);
		expect(sent.code).toBe(200);
		expect(sent.data.total).toBe(1);
		expect(sent.data.list[0]).toMatchObject({ subject: send.subject, status: emailConst.status.SENT });
		const delivery = await env.db.prepare('SELECT resend_email_id AS id FROM email WHERE type = ?')
			.bind(emailConst.type.SEND).first();
		expect(delivery.id).toBe(providerID);
		// The stable receive path keeps the body and avoids indexing an object that never uploaded.
		const put = vi.spyOn(r2Service, 'putObj').mockRejectedValue(new Error('Synthetic R2 failure'));
		try {
			expect(await deliver(mailbox, true)).not.toHaveBeenCalled();
			expect(put).toHaveBeenCalledTimes(1);
			const receivedAfterFault = await folder(emailConst.type.RECEIVE);
			expect(receivedAfterFault.data.total).toBe(2);
			const receivedId = receivedAfterFault.data.list[0].emailId;
			expect(await env.db.prepare('SELECT count(*) AS n FROM attachments WHERE email_id = ?')
				.bind(receivedId).first('n')).toBe(0);
			const recovered = await api('email/message?emailId=' + receivedId);
			expect(recovered.data.text).toContain('Isolated plain body');

			// A provider acceptance cannot be undone if the later attachment upload fails.
			rejectOutbound = false;
			const outbound = {
				...send, subject: 'Accepted before R2 failure',
				attachments: [{ filename: 'fixture.txt', type: 'text/plain', content: btoa('fixture') }],
			};
			for (let attempt = 0; attempt < 2; attempt++) {
				expect((await api('email/send', outbound)).code).not.toBe(200);
			}
			expect(requests.filter(item => item.subject === outbound.subject)).toHaveLength(2);
			expect(put).toHaveBeenCalledTimes(3);

			const failedD1 = 'Accepted before D1 failure';
			await env.db.prepare(`
				CREATE TRIGGER reject_fixture_insert BEFORE INSERT ON email
				WHEN NEW.subject = 'Accepted before D1 failure'
				BEGIN SELECT RAISE(ABORT, 'Synthetic D1 failure'); END
			`).run();
			try {
				expect((await api('email/send', { ...send, subject: failedD1 })).code).not.toBe(200);
				expect(requests.filter(item => item.subject === failedD1)).toHaveLength(1);
				expect(await env.db.prepare('SELECT count(*) AS n FROM email WHERE subject = ?')
					.bind(failedD1).first('n')).toBe(0);
			} finally {
				await env.db.prepare('DROP TRIGGER reject_fixture_insert').run();
			}
		} finally {
			put.mockRestore();
		}

		const saveBinary = vi.spyOn(r2Service, 'putObj').mockResolvedValue(undefined);
		try {
			expect(await deliver(mailbox, true)).not.toHaveBeenCalled();
			expect(saveBinary).toHaveBeenCalledOnce();
			const uploaded = saveBinary.mock.calls[0][2];
			expect(new Uint8Array(uploaded)).toEqual(binary);
			const latestMail = (await folder(emailConst.type.RECEIVE)).data.list[0];
			const attachment = await env.db.prepare('SELECT filename, size FROM attachments WHERE email_id = ?')
				.bind(latestMail.emailId).first();
			expect(attachment).toEqual({ filename: 'fixture.bin', size: binary.length });

			const before = await env.db.prepare('SELECT count(*) AS n FROM email').first('n');
			const broken = new ReadableStream({
				pull(controller) { controller.error(new Error('Synthetic stream failure')); },
			});
			await expect(deliver(mailbox, false, broken)).rejects.toThrow('Synthetic stream failure');
			expect(await env.db.prepare('SELECT count(*) AS n FROM email').first('n')).toBe(before);
			expect(saveBinary).toHaveBeenCalledOnce();
		} finally {
			saveBinary.mockRestore();
		}

		const adminToken = token;
		expect((await api('allEmail/message?emailId=' + emailId)).code).toBe(200);
		const member = 'member@example.test';
		const memberPassword = crypto.randomUUID().slice(0, 20);
		expect((await api('user/add', { email: member, password: memberPassword })).code).toBe(200);
		const memberRow = await env.db.prepare('SELECT user_id, type FROM user WHERE email = ?').bind(member).first();
		const loginMember = await api('login', { email: member, password: memberPassword });
		expect(loginMember.code).toBe(200);
		token = loginMember.data.token;
		expect((await api('email/message?emailId=' + emailId)).code).toBe(404);
		const adminDetail = 'allEmail/message?emailId=' + emailId;
		expect((await api(adminDetail)).code).toBe(403);
		const grant = await env.db.prepare(`
			INSERT INTO role_perm(role_id, perm_id)
			SELECT ?, perm_id FROM perm WHERE perm_key = 'all-email:query' RETURNING id
		`).bind(memberRow.type).first();
		expect((await api(adminDetail)).code).toBe(200);
		await env.db.prepare('DELETE FROM role_perm WHERE id = ?').bind(grant.id).run();
		expect((await api(adminDetail)).code).toBe(403);

		token = adminToken;
		expect((await api('user/setStatus', { userId: memberRow.user_id, status: userConst.status.BAN }, 'PUT')).code).toBe(200);
		expect(await env.db.prepare('SELECT key FROM cache WHERE key = ?')
			.bind(kvConst.AUTH_INFO + memberRow.user_id).first()).toBeNull();
		token = loginMember.data.token;
		expect((await api('email/message?emailId=' + emailId)).code).toBe(401);

		token = adminToken;
		expect((await api('logout', undefined, 'DELETE')).code).toBe(200);
		expect((await api('email/message?emailId=' + emailId)).code).toBe(401);
	} finally {
		vi.unstubAllGlobals();
	}
});
