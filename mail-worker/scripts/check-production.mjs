import { appendFileSync } from 'node:fs';
import { legacySchemaCheck, schemaCheck, settingsCheck } from '../src/init/schema-check.mjs';

const {
	CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account,
	NAME: worker, CUSTOM_DOMAIN: hostname, D1_DATABASE_ID: database, KV_NAMESPACE_ID: namespace,
	R2_BUCKET_NAME: bucket, GITHUB_SHA: commit, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary,
} = process.env;

async function cf(path, sql) {
	const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/${path}`, {
		method: sql ? 'POST' : 'GET',
		headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
		body: sql ? JSON.stringify({ sql }) : undefined,
		signal: AbortSignal.timeout(20000),
	});
	const payload = response.ok ? await response.json() : null;
	if (!payload?.success) throw new Error(`Cloudflare API check failed (HTTP ${response.status})`);
	return payload.result;
}

async function query(sql) {
	const [result] = await cf(`d1/database/${database}/query`, sql);
	if (!result?.success || result.results.length !== 1) throw new Error('D1 readiness query failed');
	return result.results[0];
}

try {
	if (!token || !account || worker !== 'cloud-mail' || hostname !== 'mail.chenyudian.us.kg' ||
		!database || !namespace || !/^[a-f0-9]{40}$/.test(commit ?? '') || !output || !summary) {
		throw new Error('Required production settings are missing or target a different Worker or hostname');
	}
	const script = `workers/scripts/${worker}`;
	const { bindings } = await cf(`${script}/settings`);
	const binding = (name, type) => bindings.find(value => value.name === name && value.type === type);
	const d1 = binding('db', 'd1');
	const kv = binding('kv', 'kv_namespace');
	if ((d1?.id ?? d1?.database_id) !== database ||
		(kv?.namespace_id ?? kv?.id) !== namespace ||
		(binding('r2', 'r2_bucket')?.bucket_name ?? '') !== (bucket ?? '')) {
		throw new Error('Configured D1, KV or R2 does not match the active Worker binding');
	}
	const domains = (await cf(`workers/domains?service=${worker}`)).filter(domain => domain.service === worker);
	if (domains.length !== 1 || domains[0].hostname !== hostname) {
		throw new Error('Configured custom hostname does not match the active Worker route');
	}

	const { duplicate_groups } = await query(`
		SELECT count(*) AS duplicate_groups FROM (
			SELECT 1 FROM user GROUP BY email COLLATE NOCASE HAVING count(*) > 1
		)
	`);
	if (duplicate_groups !== 0) throw new Error('D1 has case-insensitive email collisions; resolve them before deploying');
	const currentSchema = (await query(schemaCheck)).ready;
	if (!(await query(settingsCheck)).ready ||
		(!currentSchema && !(await query(legacySchemaCheck)).ready)) {
		throw new Error('D1 is not ready; production deployment stopped before publishing');
	}

	const { deployments } = await cf(`${script}/deployments`);
	const current = deployments.sort((a, b) => b.created_on.localeCompare(a.created_on))[0]?.versions;
	if (current?.length !== 1 || current[0].percentage !== 100) throw new Error('Expected one active production version');
	const previous = current[0].version_id;
	const version = await cf(`${script}/versions/${previous}`);
	if (process.argv.includes('--verify-deployed')) {
		if (version.annotations?.['workers/tag'] !== commit || !currentSchema) {
			throw new Error('Production Worker commit or migrated D1 schema does not match');
		}
		console.log('Active Worker commit and migrated schema verified.');
	} else if (version.annotations?.['workers/tag'] === commit) {
		appendFileSync(output, 'needed=false\n');
		console.log('This commit already serves production traffic.');
	} else {
		const { bookmark } = await cf(`d1/database/${database}/time_travel/bookmark`);
		if (!bookmark) throw new Error('No D1 recovery bookmark was returned');
		appendFileSync(summary, `Previous Worker: \`${previous}\`\n\nD1 recovery bookmark: \`${bookmark}\`\n`);
		appendFileSync(output, 'needed=true\n');
		console.log('Production bindings, schema, integrity and recovery point verified.');
	}
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
}
