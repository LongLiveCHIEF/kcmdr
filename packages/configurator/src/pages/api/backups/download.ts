import { pipeline } from 'node:stream/promises';
import type { NextApiRequest, NextApiResponse } from 'next';
import { serverSchema } from '@/env/schema.mjs';
import { takeDownload } from '@/server/helpers/backup-downloads';
import { getBackupContext, openBackup } from '@/server/helpers/backups';
import { getLogger } from '@/server/helpers/logger';
import { getErrorMessage } from '@/utils/exception-handling';

// The response is streamed.
export const config = { api: { responseLimit: false } };

/** Sends the backup that a token from `backups.prepareDownload` is for. */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
	if (req.method !== 'GET') {
		return res.status(405).json({ error: 'Method not allowed' });
	}
	const name = typeof req.query.token === 'string' ? takeDownload(req.query.token) : null;
	if (name == null) {
		return res.status(403).json({ error: 'This download link was used or has expired. Start the download again.' });
	}
	try {
		const { stream, size } = await openBackup(getBackupContext(serverSchema.parse(process.env)), name);
		res.setHeader('Content-Type', 'application/gzip');
		res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
		res.setHeader('Content-Length', size);
		res.setHeader('Cache-Control', 'no-store');
		await pipeline(stream, res);
	} catch (e) {
		getLogger().error(`Could not send ${name}: ${getErrorMessage(e)}`);
		if (res.headersSent) {
			res.destroy();
		} else {
			res.status(500).json({ error: getErrorMessage(e) });
		}
	}
}
