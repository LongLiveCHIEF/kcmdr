import { randomUUID } from 'node:crypto';

const VALID_MS = 60 * 1000;

// Next.js can load this module more than once in one process, so the tokens live on globalThis.
const shared = globalThis as typeof globalThis & {
	__ratosBackupDownloads?: Map<string, { name: string; expiresAt: number }>;
};
const getDownloads = () => (shared.__ratosBackupDownloads ??= new Map());

/** Returns a token that allows one download, so that the password isn't needed in a link. */
export const createDownload = (name: string) => {
	const downloads = getDownloads();
	downloads.forEach(({ expiresAt }, token) => expiresAt < Date.now() && downloads.delete(token));
	const token = randomUUID();
	downloads.set(token, { name, expiresAt: Date.now() + VALID_MS });
	return token;
};

/** The backup a token is for, or null when it was used or has expired. */
export const takeDownload = (token: string) => {
	const download = getDownloads().get(token);
	getDownloads().delete(token);
	return download != null && download.expiresAt >= Date.now() ? download.name : null;
};
