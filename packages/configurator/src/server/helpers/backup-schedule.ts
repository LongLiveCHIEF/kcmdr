import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { getScriptRoot } from '@/server/helpers/file-operations';
import { assertHostCanBeChanged } from '@/server/helpers/host-settings';
import { CronExpression } from '@/zods/backups';

/** Ends the line in the user's crontab that belongs to RatOS. Everything else there is left alone. */
const MARKER = '# RatOS scheduled backup';

const crontab = async (args: string[], input = '') => {
	const running = promisify(execFile)('crontab', args, { env: { ...process.env, LC_ALL: 'C' }, timeout: 15 * 1000 });
	running.child.stdin?.on('error', () => {});
	running.child.stdin?.end(input);
	try {
		return (await running).stdout;
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
			throw new Error('Scheduled backups need cron, which is not installed. Run `sudo apt install cron` over SSH.');
		}
		throw e;
	}
};

const readCrontab = async () => {
	try {
		return await crontab(['-l']);
	} catch (e) {
		// Any other error must not look like an empty crontab, or saving would delete the user's own jobs.
		if (/no crontab for/i.test((e as { stderr?: string }).stderr ?? '')) {
			return '';
		}
		throw e;
	}
};

const isOurs = (line: string) => line.trimEnd().endsWith(MARKER);

/** The cron expression of the scheduled backups, or null when they are off. */
export const getBackupSchedule = async (): Promise<string | null> => {
	const line = (await readCrontab()).split('\n').find(isOurs);
	const expression = CronExpression.safeParse(line?.trim().split(/\s+/).slice(0, 5).join(' '));
	return expression.success ? expression.data : null;
};

export const setBackupSchedule = async (expression: string | null) => {
	assertHostCanBeChanged();
	const lines = (await readCrontab()).split('\n').filter((line) => !isOurs(line));
	while (lines.at(-1) === '') {
		lines.pop();
	}
	if (expression != null) {
		const cli = path.resolve(getScriptRoot(), '../../../cli/bin/ratos');
		// The shell needs the quotes, cron the escaped percent signs.
		const command = `'${cli.replace(/'/g, `'\\''`)}' backup create --scheduled > /dev/null 2>&1`.replace(/%/g, '\\%');
		lines.push(`${CronExpression.parse(expression)} ${command} ${MARKER}`);
	}
	await crontab(['-'], lines.length > 0 ? `${lines.join('\n')}\n` : '');
};
