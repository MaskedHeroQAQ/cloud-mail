import { AsyncLocalStorage } from 'node:async_hooks';
import i18next from 'i18next';
import zh from './zh.js'
import en from './en.js'
import app from '../hono/hono';

const requestLanguage = new AsyncLocalStorage();

app.use('*', (c, next) => {
	const language = c.req.header('accept-language')?.split(/[-,;]/, 1)[0].trim().toLowerCase() || 'en';
	return requestLanguage.run(language, next);
});

const resources = {
	en: {
		translation: en
	},
	zh: {
		translation: zh,
	},
};

i18next.init({
	lng: 'en',
	fallbackLng: 'en',
	resources,
});

export const t = (key, values) => i18next.t(key, { ...values, lng: requestLanguage.getStore() || 'en' })

export default i18next;
