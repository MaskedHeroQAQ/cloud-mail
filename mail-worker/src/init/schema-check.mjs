import { getTableColumns, getTableName } from 'drizzle-orm';
import account from '../entity/account.js';
import { att } from '../entity/att.js';
import cache from '../entity/cache.js';
import email from '../entity/email.js';
import folder from '../entity/folder.js';
import { oauth } from '../entity/oauth.js';
import perm from '../entity/perm.js';
import regKey from '../entity/reg-key.js';
import rolePerm from '../entity/role-perm.js';
import role from '../entity/role.js';
import setting from '../entity/setting.js';
import { star } from '../entity/star.js';
import user from '../entity/user.js';
import verifyRecord from '../entity/verify-record.js';

const tables = [account, att, cache, email, folder, oauth, perm, regKey, rolePerm, role, setting, star, user, verifyRecord];
const required = tables.flatMap(table => Object.values(getTableColumns(table))
	.map(column => [getTableName(table), column.name]));
const addedColumns = new Set(['email.trash_time', 'email.folder_id', 'setting.trash_clean_days', 'role.folder_count']);

// Both the previous and the upstream index names are safe if they enforce the same constraint.
export const emailIndexCheck = `
	SELECT EXISTS (
		SELECT 1 FROM pragma_index_list('user') AS idx
		WHERE idx.[unique] = 1 AND idx.partial = 0
		AND (SELECT count(*) FROM pragma_index_xinfo(idx.name) WHERE [key] = 1) = 1
		AND EXISTS (
			SELECT 1 FROM pragma_index_xinfo(idx.name)
			WHERE [key] = 1 AND name = 'email' AND coll = 'NOCASE'
		)
	) AS ready
`;

const checkColumns = columns => `
	WITH required(table_name, column_name) AS (VALUES ${columns.map(([t, c]) => `('${t}', '${c}')`).join(',')})
	SELECT NOT EXISTS (
		SELECT 1 FROM required
		WHERE NOT EXISTS (
			SELECT 1 FROM pragma_table_info(required.table_name) AS actual
			WHERE actual.name = required.column_name
		)
	) AND (${emailIndexCheck}) AS ready
`;

const beforeSummary = required.filter(([table, column]) =>
	table !== 'cache' && !(table === 'email' && column === 'summary')
);
export const schemaCheck = checkColumns(required);
export const preSummarySchemaCheck = checkColumns(beforeSummary);
export const legacySchemaCheck = checkColumns(beforeSummary.filter(([table, column]) =>
	table !== 'folder' && !addedColumns.has(`${table}.${column}`)
));

export const settingsCheck = `
	SELECT count(*) = 1 AND coalesce(sum(auto_refresh NOT IN (1, 2)), 0) = 0 AS ready
	FROM setting
`;
