import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type { NextApiRequest, NextApiResponse } from 'next';
import { serverSchema } from '@/env/schema.mjs';
import { getBackupContext, importBackup, withTemporaryPath } from '@/server/helpers/backups';
import { getLogger } from '@/server/helpers/logger';
import { getErrorMessage } from '@/utils/exception-handling';

export const config = { api: { bodyParser: false } };

const MAX_BYTES = 1024 ** 3;

class TooLargeError extends Error {}

/** Takes a bundle as the request body. Nothing in it is used until it is restored. */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
	if (req.method !== 'POST') {
		return res.status(405).json({ error: 'Method not allowed' });
	}
	// Browsers don't let other websites send this type without asking, and this server doesn't allow it.
	if (req.headers['content-type'] !== 'application/gzip') {
		return res.status(415).json({ error: 'Send the backup as application/gzip.' });
	}
	try {
		const context = getBackupContext(serverSchema.parse(process.env));
		const name = await withTemporaryPath(context, async (temporary) => {
			let bytes = 0;
			await pipeline(
				req,
				async function* (source) {
					for await (const chunk of source) {
						bytes += chunk.length;
						if (bytes > MAX_BYTES) {
							throw new TooLargeError('This file is too large to be a RatOS backup.');
						}
						yield chunk;
					}
				},
				createWriteStream(temporary, { mode: 0o600 }),
			);
			return await importBackup(context, temporary);
		});
		return res.status(200).json({ name });
	} catch (e) {
		getLogger().error(`Could not add the uploaded backup: ${getErrorMessage(e)}`);
		return res.status(e instanceof TooLargeError ? 413 : 400).json({ error: getErrorMessage(e) });
	}
}
