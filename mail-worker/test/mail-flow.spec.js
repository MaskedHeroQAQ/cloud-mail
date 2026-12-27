// Run with: pnpm exec vitest run test/mail-flow.spec.js
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import { emailConst, settingConst } from '../src/const/entity-const.js';
import kvConst from '../src/const/kv-const.js';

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
	async function api(path, body) {
		const ctx = createExecutionContext();
		const req = new Request('https://cloud-mail.example.test/api/' + path, {
			method: body === undefined ? 'GET' : 'POST',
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

	async function deliver(to) {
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
			'Isolated plain body',
			'--isolated-mime',
			'Content-Type: text/html; charset=UTF-8',
			'',
			'<p>Isolated HTML body</p>',
			'--isolated-mime--',
			'',
		].join('\r\n');
		const ctx = createExecutionContext();
		const setReject = vi.fn();
		const forward = vi.fn(() => { throw new Error('External forwarding is disabled in this test'); });
		await worker.email({
			from: 'bounce@sender.test',
			to,
			raw: new Response(mime).body,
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
		const folder = type => api('email/list?accountId=' + accountId + '&type=' + type + '&allReceive=0&full=1');

		expect(await deliver(mailbox)).not.toHaveBeenCalled();
		expect(await deliver('missing@example.test')).toHaveBeenCalledWith('Recipient not found');
		const inbox = await folder(emailConst.type.RECEIVE);
		expect(inbox.code).toBe(200);
		expect(inbox.data.total).toBe(1);
		expect(inbox.data.list[0]).toMatchObject({
			accountId, subject: '隔离收件', sendEmail: 'author@sender.test', senderEmail: 'bounce@sender.test',
			toEmail: mailbox, content: '<p>Isolated HTML body</p>', status: emailConst.status.RECEIVE,
			text: expect.stringContaining('Isolated plain body'),
		});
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
	} finally {
		vi.unstubAllGlobals();
	}
});
