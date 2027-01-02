import { Command } from 'commander';
import { copyFile } from 'node:fs/promises';
import { echo } from 'zx';
import { getRealPath, loadEnvironment, renderApiResults, renderError } from '@/cli/util';
import {
	createBackup,
	createScheduledBackup,
	getBackupContext,
	importBackup,
	listBackups,
	restoreBackup,
	withTemporaryPath,
} from '@/server/helpers/backups';
import { BackupName } from '@/zods/backups';

const fail = (e: unknown) => renderError(e instanceof Error ? e.message : String(e), { exitCode: 1 });

const getContext = () => {
	if (process.getuid?.() === 0) {
		// The configurator could not read or delete files that belong to root.
		throw new Error('Run this command without sudo.');
	}
	return getBackupContext(loadEnvironment());
};

export const backup = (program: Command) => {
	const command = program
		.command('backup')
		.description("Back up and restore Moonraker's database and the printer configuration");

	command
		.command('create')
		.description('Make a backup')
		.option('--scheduled', 'Used by the cron job: shows the result on the System Status page')
		.action(async (options) => {
			try {
				const context = getContext();
				const name = options.scheduled ? await createScheduledBackup(context) : await createBackup(context, 'manual');
				renderApiResults({ result: 'success', message: `Saved ${name}` });
			} catch (e) {
				fail(e);
			}
		});

	command
		.command('list')
		.description('List the backups on this printer, newest first')
		.action(async () => {
			try {
				const backups = await listBackups(getContext());
				echo(backups.length > 0 ? backups.map((b) => b.name).join('\n') : 'There are no backups.');
			} catch (e) {
				fail(e);
			}
		});

	command
		.command('restore')
		.description('Restore a backup, and restart Moonraker and Klipper')
		.argument('<backup>', 'A name from `ratos backup list`, or the path of a backup file')
		.action(async (nameOrPath) => {
			try {
				const context = getContext();
				const name = BackupName.safeParse(nameOrPath).success
					? nameOrPath
					: await withTemporaryPath(context, async (temporary) => {
							await copyFile(await getRealPath(program, nameOrPath), temporary);
							return await importBackup(context, temporary);
						});
				const safetyBackup = await restoreBackup(context, name);
				renderApiResults({ result: 'success', message: `Restored ${name}. The state before is in ${safetyBackup}` });
			} catch (e) {
				fail(e);
			}
		});

	return command;
};
