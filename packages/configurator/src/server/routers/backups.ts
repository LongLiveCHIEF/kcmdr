import { z } from 'zod';
import { serverSchema } from '@/env/schema.mjs';
import { createDownload } from '@/server/helpers/backup-downloads';
import { getBackupSchedule, setBackupSchedule } from '@/server/helpers/backup-schedule';
import {
	createBackup,
	deleteBackup,
	getBackupContext,
	getBackupManifest,
	getBackupPath,
	listBackups,
	readBackupSettings,
	readScheduledBackupResult,
	restoreBackup,
	writeBackupSettings,
} from '@/server/helpers/backups';
import { ServerCache } from '@/server/helpers/cache';
import { checkPassword } from '@/server/helpers/host-settings';
import { getLogger } from '@/server/helpers/logger';
import { withErrors } from '@/server/routers/host';
import { publicProcedure, router } from '@/server/trpc';
import { getErrorMessage } from '@/utils/exception-handling';
import { BackupName, BackupSettings, CronExpression, ProtectedBackupInput } from '@/zods/backups';

const getContext = () => getBackupContext(serverSchema.parse(process.env));
const getDataDir = () => serverSchema.parse(process.env).RATOS_DATA_DIR;

/** The configurator has no login. What reads or replaces the contents of a backup needs the host user's password. */
export const backupsRouter = router({
	status: publicProcedure.query(() =>
		withErrors(async () => {
			const context = getContext();
			const [backups, settings, lastScheduled, schedule] = await Promise.all([
				listBackups(context),
				readBackupSettings(getDataDir()),
				readScheduledBackupResult(context),
				getBackupSchedule().then(
					(expression) => ({ expression, error: null }),
					(e) => ({ expression: null, error: getErrorMessage(e) }),
				),
			]);
			return { backups, settings, lastScheduled, schedule };
		}),
	),
	create: publicProcedure.mutation(() => withErrors(() => createBackup(getContext(), 'manual'))),
	delete: publicProcedure
		.input(BackupName)
		.mutation(({ input }) => withErrors(() => deleteBackup(getContext(), input))),
	saveSettings: publicProcedure
		.input(BackupSettings)
		.mutation(({ input }) => withErrors(() => writeBackupSettings(getDataDir(), input))),
	/** null turns scheduled backups off. */
	saveSchedule: publicProcedure
		.input(z.object({ expression: CronExpression.nullable() }))
		.mutation(({ input }) => withErrors(() => setBackupSchedule(input.expression))),
	manifest: publicProcedure
		.input(BackupName)
		.query(({ input }) => withErrors(() => getBackupManifest(getContext(), input))),
	/** Returns a token for /api/backups/download. */
	prepareDownload: publicProcedure.input(ProtectedBackupInput).mutation(({ input }) =>
		withErrors(async () => {
			await checkPassword(input.currentPassword);
			getBackupPath(getContext(), input.name);
			return createDownload(input.name);
		}),
	),
	/** Returns the name of the backup that was made of the state before. */
	restore: publicProcedure.input(ProtectedBackupInput).mutation(({ input }) =>
		withErrors(async () => {
			await checkPassword(input.currentPassword);
			getLogger().info(`Restoring ${input.name}`);
			const safetyBackup = await restoreBackup(getContext(), input.name);
			ServerCache.flushAll();
			getLogger().info(`Restored ${input.name}. The state before is in ${safetyBackup}.`);
			return safetyBackup;
		}),
	),
});
