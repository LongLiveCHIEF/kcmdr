import { execFileSync } from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { describeSchedule, getSchedule, toCronExpression } from '@/helpers/backup-schedule';
import { createDownload, takeDownload } from '@/server/helpers/backup-downloads';
import { getBackupSchedule, setBackupSchedule } from '@/server/helpers/backup-schedule';
import {
	createBackup,
	createScheduledBackup,
	deleteBackup,
	getBackupManifest,
	importBackup,
	isBackupRunning,
	listBackups,
	readBackupSettings,
	readScheduledBackupResult,
	restoreBackup,
	writeBackupSettings,
	type BackupContext,
} from '@/server/helpers/backups';
import { BackupName, CronExpression } from '@/zods/backups';

const SQLITE_HEADER = 'SQLite format 3\0';

describe('backups', () => {
	let root: string;
	let context: BackupContext;
	let server: http.Server;
	let calls: string[];
	let moonraker: { database: string; printState: string; rejectRestore: boolean };
	const at = (...parts: string[]) => path.join(root, ...parts);
	const backupsDir = () => at('ratos/backups');
	const write = (file: string, content: string) => {
		mkdirSync(path.dirname(at(file)), { recursive: true });
		writeFileSync(at(file), content);
	};
	const read = (file: string) => readFileSync(at(file), 'utf-8');

	beforeEach(async () => {
		root = mkdtempSync(path.join(tmpdir(), 'ratos-backups-'));
		calls = [];
		moonraker = { database: 'old', printState: 'standby', rejectRestore: false };
		server = http.createServer((request, response) => {
			const url = new URL(request.url!, 'http://localhost');
			const answer = (status: number, body: unknown) => {
				response.statusCode = status;
				response.end(JSON.stringify(body));
			};
			const file = at('moonraker-backups', url.searchParams.get('filename') ?? '');
			if (request.method === 'POST') {
				calls.push(url.pathname);
			}
			switch (url.pathname) {
				case '/server/database/backup':
					if (moonraker.printState === 'printing') {
						return answer(400, { error: { message: 'Cannot backup when Klipper is printing' } });
					}
					write(path.relative(root, file), SQLITE_HEADER + moonraker.database);
					return answer(200, { result: { backup_path: file } });
				case '/server/database/restore':
					if (moonraker.rejectRestore) {
						return answer(400, { error: { message: 'Invalid database for restoration' } });
					}
					moonraker.database = readFileSync(file, 'utf-8').slice(SQLITE_HEADER.length);
					return answer(200, { result: {} });
				case '/printer/objects/query':
					return answer(200, { result: { status: { print_stats: { state: moonraker.printState } } } });
				default:
					return answer(200, { result: {} });
			}
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		context = {
			environment: { KLIPPER_CONFIG_PATH: at('config'), RATOS_DATA_DIR: at('ratos') },
			moonrakerUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			pollMs: 1,
			waitMs: 1000,
		};
		write('config/printer.cfg', 'old');
		write('config/macros/mine.cfg', 'old macro');
		write('config/.theme/.git/HEAD', 'ref');
		write('config/.theme/custom.css', 'theme');
		write('release/RatOS.cfg', 'release');
		symlinkSync(at('release'), at('config/RatOS'));
		write('ratos/last-printer-settings.json', '{"old":true}');
		write('ratos/updater-state.json', '{}');
		vi.stubEnv('RATOS_SCRIPT_DIR', at('ratos-configurator/packages/configurator/src/scripts'));
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		server.close();
		rmSync(root, { recursive: true, force: true });
	});

	const getContents = (name: string) =>
		execFileSync('tar', ['-tzf', path.join(backupsDir(), name)])
			.toString()
			.split('\n')
			.filter((entry) => entry !== '' && !entry.endsWith('/'))
			.sort();

	test('bundles the database, configuration and printer settings, and nothing that belongs to RatOS', async () => {
		const name = await createBackup(context, 'manual');
		expect(getContents(name)).toEqual([
			'config/macros/mine.cfg',
			'config/printer.cfg',
			'manifest.json',
			'moonraker.db',
			'ratos/last-printer-settings.json',
		]);
		expect(await listBackups(context)).toMatchObject([{ name, kind: 'manual' }]);
		expect(await getBackupManifest(context, name)).toMatchObject({ format: 1, kind: 'manual' });
		// Readable by this user only, and nothing left behind
		expect(statSync(path.join(backupsDir(), name)).mode & 0o777).toBe(0o600);
		expect(statSync(backupsDir()).mode & 0o777).toBe(0o700);
		expect(readdirSync(backupsDir())).toEqual([name]);
		expect(readdirSync(at('moonraker-backups'))).toEqual([]);
	});

	test('restores everything and backs up the state before', async () => {
		const name = await createBackup(context, 'manual');
		moonraker.database = 'new';
		write('config/printer.cfg', 'new');
		write('config/added-later.cfg', 'kept');
		rmSync(at('config/macros'), { recursive: true });
		write('ratos/last-printer-settings.json', '{"new":true}');
		calls = [];

		const safetyBackup = await restoreBackup(context, name);
		expect(read('config/printer.cfg')).toBe('old');
		expect(read('config/macros/mine.cfg')).toBe('old macro');
		expect(read('config/added-later.cfg')).toBe('kept');
		expect(read('ratos/last-printer-settings.json')).toBe('{"old":true}');
		expect(moonraker.database).toBe('old');
		expect(calls).toEqual(['/server/database/backup', '/server/database/restore', '/machine/services/restart']);
		expect(readdirSync(at('moonraker-backups'))).toEqual([]);

		await restoreBackup(context, safetyBackup);
		expect(read('config/printer.cfg')).toBe('new');
		expect(moonraker.database).toBe('new');
	});

	test('puts the files back when Moonraker rejects the database', async () => {
		const name = await createBackup(context, 'manual');
		write('config/printer.cfg', 'new');
		rmSync(at('config/macros/mine.cfg'));
		moonraker.rejectRestore = true;
		await expect(restoreBackup(context, name)).rejects.toThrow('put back as it was. Invalid database');
		expect(read('config/printer.cfg')).toBe('new');
		expect(existsSync(at('config/macros/mine.cfg'))).toBe(false);
		expect(calls).not.toContain('/machine/services/restart');
	});

	test('changes nothing while printing or updating', async () => {
		const name = await createBackup(context, 'manual');
		write('config/printer.cfg', 'new');
		moonraker.printState = 'paused';
		await expect(restoreBackup(context, name)).rejects.toThrow('printer is paused');
		moonraker.printState = 'standby';
		const state = { runId: '1', status: 'running', handoff: false, startedAt: 1, error: null, steps: [] };
		write('ratos/updater-state.json', JSON.stringify({ ...state, updatedAt: Date.now() }));
		await expect(restoreBackup(context, name)).rejects.toThrow('being updated');
		expect(read('config/printer.cfg')).toBe('new');
	});

	test('keeps the newest backups and all uploads', async () => {
		await writeBackupSettings(at('ratos'), { beforeUpdate: false, keep: 2 });
		expect(await readBackupSettings(at('ratos'))).toEqual({ beforeUpdate: false, keep: 2 });
		mkdirSync(backupsDir(), { recursive: true });
		const names = ['1-manual', '2-update', '3-upload', '4-scheduled'].map(
			(name) => `ratos-backup-20270101-00000${name}.tar.gz`,
		);
		names.forEach((name, i) => {
			writeFileSync(path.join(backupsDir(), name), '');
			utimesSync(path.join(backupsDir(), name), 1000 + i, 1000 + i);
		});
		const name = await createBackup(context, 'manual');
		expect((await listBackups(context)).map((b) => b.name)).toEqual([name, names[3], names[2]]);
		await deleteBackup(context, names[2]);
		expect(await listBackups(context)).toHaveLength(2);
	});

	test('restores the oldest backup even when it is about to be replaced', async () => {
		await writeBackupSettings(at('ratos'), { beforeUpdate: true, keep: 1 });
		const name = await createBackup(context, 'manual');
		write('config/printer.cfg', 'new');
		await restoreBackup(context, name);
		expect(read('config/printer.cfg')).toBe('old');
	});

	test('runs one at a time, and recovers from a process that died', async () => {
		const results = await Promise.allSettled([createBackup(context, 'manual'), createBackup(context, 'manual')]);
		expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
		expect(await isBackupRunning(context)).toBe(false);
		write('ratos/backups/.lock', String(process.pid));
		expect(await isBackupRunning(context)).toBe(true);
		await expect(createBackup(context, 'manual')).rejects.toThrow('Another backup');
		write('ratos/backups/.lock', '999999999');
		expect(await isBackupRunning(context)).toBe(false);
		await createBackup(context, 'manual');
	});

	test('remembers how the last scheduled backup went', async () => {
		moonraker.printState = 'printing';
		await expect(createScheduledBackup(context)).rejects.toThrow('Cannot backup');
		expect((await readScheduledBackupResult(context))?.error).toContain('Klipper is printing');
		moonraker.printState = 'standby';
		await createScheduledBackup(context);
		expect((await readScheduledBackupResult(context))?.error).toBeNull();
	});

	describe('uploads', () => {
		const pack = (prepare: (directory: string) => void) => {
			const directory = at('upload');
			rmSync(directory, { recursive: true, force: true });
			write('upload/manifest.json', JSON.stringify(manifest));
			write('upload/moonraker.db', `${SQLITE_HEADER}uploaded`);
			write('upload/config/printer.cfg', 'uploaded');
			mkdirSync(at('upload/ratos'));
			prepare(directory);
			execFileSync('tar', ['-czf', at('upload.tar.gz'), '-C', directory, '.']);
			return at('upload.tar.gz');
		};
		const manifest = { format: 1, createdAt: 1, kind: 'manual', hostname: 'other', ratosVersion: '3.0.0' };

		test('can be restored', async () => {
			const name = await importBackup(
				context,
				pack(() => {}),
			);
			expect(await listBackups(context)).toMatchObject([{ name, kind: 'upload' }]);
			await restoreBackup(context, name);
			expect(read('config/printer.cfg')).toBe('uploaded');
			expect(moonraker.database).toBe('uploaded');
		});

		test('never write into RatOS or through links', async () => {
			const name = await importBackup(
				context,
				pack(() => {
					write('upload/config/RatOS/RatOS.cfg', 'changed');
					write('upload/config/.theme/custom.css', 'changed');
				}),
			);
			await restoreBackup(context, name);
			expect(read('release/RatOS.cfg')).toBe('release');
			expect(read('config/.theme/custom.css')).toBe('theme');
		});

		test('are rejected when they are not a RatOS backup', async () => {
			const isRejected = async (reason: string, prepare: (directory: string) => void) =>
				expect(importBackup(context, pack(prepare))).rejects.toThrow(reason);
			await isRejected('links', (d) => symlinkSync('/etc', path.join(d, 'config/etc')));
			await isRejected('newer RatOS', () => write('upload/manifest.json', JSON.stringify({ ...manifest, format: 2 })));
			await isRejected('manifest.json', () => rmSync(at('upload/manifest.json')));
			await isRejected('ratos is missing', () => rmSync(at('upload/ratos'), { recursive: true }));
			await isRejected('database', () => write('upload/moonraker.db', 'nope'));
			write('text.tar.gz', 'not an archive');
			await expect(importBackup(context, at('text.tar.gz'))).rejects.toThrow('not a RatOS backup');
			execFileSync('tar', ['-czPf', at('outside.tar.gz'), '--transform=s|^.*$|../../escaped|', at('text.tar.gz')]);
			await expect(importBackup(context, at('outside.tar.gz'))).rejects.toThrow();
			expect(existsSync(at('ratos/escaped'))).toBe(false);
			expect(readdirSync(backupsDir())).toEqual([]);
		});
	});

	test('only accepts names of backups', () => {
		expect(BackupName.safeParse('ratos-backup-20270101-030000-manual-2.tar.gz').success).toBe(true);
		for (const name of ['', '.lock', '../printer.cfg', 'ratos-backup-20270101-030000-manual.tar.gz/../../x']) {
			expect(BackupName.safeParse(name).success).toBe(false);
		}
	});

	test('download links work once', () => {
		const token = createDownload('a');
		expect(takeDownload(token)).toBe('a');
		expect(takeDownload(token)).toBeNull();
		const expired = createDownload('b');
		vi.useFakeTimers({ now: Date.now() + 2 * 60 * 1000 });
		expect(takeDownload(expired)).toBeNull();
		vi.useRealTimers();
	});
});

describe('backup schedule', () => {
	let root: string;
	const file = () => path.join(root, 'crontab');

	beforeEach(() => {
		root = mkdtempSync(path.join(tmpdir(), 'ratos-crontab-'));
		vi.stubEnv('RATOS_DEV_HOST_DIR', root);
		vi.stubEnv('RATOS_SCRIPT_DIR', '/home/pi/100%/packages/configurator/src/scripts');
		vi.stubEnv('PATH', `${path.resolve(__dirname, '../../../scripts/dev/host')}:${process.env.PATH}`);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});

	test('changes only its own line', async () => {
		expect(await getBackupSchedule()).toBeNull();
		await setBackupSchedule('0 3 * * *');
		const line = `'/home/pi/100\\%/packages/cli/bin/ratos' backup create --scheduled > /dev/null 2>&1 # RatOS scheduled backup`;
		expect(readFileSync(file(), 'utf-8')).toBe(`0 3 * * * ${line}\n`);
		writeFileSync(file(), `# mine\n5 * * * * echo hi\n${readFileSync(file(), 'utf-8')}`);
		await setBackupSchedule('30 4 * * 1');
		expect(await getBackupSchedule()).toBe('30 4 * * 1');
		expect(readFileSync(file(), 'utf-8')).toBe(`# mine\n5 * * * * echo hi\n30 4 * * 1 ${line}\n`);
		await setBackupSchedule(null);
		expect(readFileSync(file(), 'utf-8')).toBe('# mine\n5 * * * * echo hi\n');
	});

	test('keeps the crontab when it can not be read', async () => {
		mkdirSync(file());
		await expect(setBackupSchedule('0 3 * * *')).rejects.toThrow();
		vi.stubEnv('PATH', path.join(root, 'empty'));
		await expect(getBackupSchedule()).rejects.toThrow('not installed');
	});

	test('only accepts numeric cron fields', () => {
		for (const value of ['0 3 * * *', '*/15 0-6/2 1,15 * 7', ' 0  3 * * 1 ']) {
			expect(CronExpression.safeParse(value).success).toBe(true);
		}
		expect(CronExpression.parse(' 0  3 * * 1 ')).toBe('0 3 * * 1');
		const invalid = ['', '* * * *', '60 * * * *', '0 24 * * *', '5/10 * * * *', '*/0 * * * *', '9-3 * * * *'];
		for (const value of [...invalid, '@reboot', '0 3 * * * rm', '0 3 * * $(id)', '0 3 * * *\n* * * * * id']) {
			expect(CronExpression.safeParse(value).success).toBe(false);
		}
	});

	test('converts between the form and cron', () => {
		expect(describeSchedule(null)).toBe('Off');
		expect(describeSchedule('5 3 * * *')).toBe('Every day at 03:05');
		expect(describeSchedule('0 22 * * 7')).toBe('Every Sunday at 22:00');
		expect(describeSchedule('0 */6 * * *')).toBe('Custom: 0 */6 * * *');
		for (const expression of [null, '5 3 * * *', '0 22 * * 3', '0 */6 * * *']) {
			expect(toCronExpression(getSchedule(expression))).toBe(expression);
		}
	});
});
