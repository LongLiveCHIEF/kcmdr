import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import {
	chmod,
	copyFile,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	unlink,
	writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ConnectionError, HttpError, requestJson } from '@/server/helpers/json-request';
import { isInterrupted, readUpdaterState } from '@/server/helpers/updater-state';
import { getReleaseVersion } from '@/server/helpers/version';
import {
	BACKUP_FORMAT,
	BackupManifest,
	BackupName,
	BackupSettings,
	getBackupKind,
	type BackupKind,
} from '@/zods/backups';

// The updater and the CLI bundle this module, so don't use the server's logger here.

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const TEMPORARY_PREFIX = '.tmp-';
const MANIFEST = 'manifest.json';
const DATABASE = 'moonraker.db';
const CONFIG = 'config';
const SETTINGS = 'ratos';
/** Uncompressed. Keeps a crafted upload from filling the disk. */
const MAX_CONTENT_BYTES = 2 * 1024 ** 3;

export interface BackupContext {
	environment: { KLIPPER_CONFIG_PATH: string; RATOS_DATA_DIR: string };
	moonrakerUrl: string;
	/** Time between attempts while waiting for Moonraker. */
	pollMs: number;
	/** How long to keep waiting for Moonraker. */
	waitMs: number;
}

export const getBackupContext = (environment: BackupContext['environment']): BackupContext => ({
	environment,
	moonrakerUrl: process.env.RATOS_MOONRAKER_URL ?? 'http://127.0.0.1:7125',
	pollMs: 2 * SECOND,
	waitMs: 3 * MINUTE,
});

const getErrorCode = (e: unknown) => (e as NodeJS.ErrnoException | null)?.code;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const lstatOrNull = (file: string) =>
	lstat(file).catch((e) => {
		if (getErrorCode(e) === 'ENOENT') {
			return null;
		}
		throw e;
	});

const writeJson = async (file: string, content: unknown) => {
	const temporary = `${file}.${randomUUID()}.tmp`;
	await writeFile(temporary, JSON.stringify(content, null, '\t'));
	await rename(temporary, file);
};

/* Settings */

const getSettingsFile = (dataDir: string) => path.join(dataDir, 'backup-settings.json');

export const readBackupSettings = async (dataDir: string): Promise<BackupSettings> => {
	try {
		return BackupSettings.parse(JSON.parse(await readFile(getSettingsFile(dataDir), 'utf-8')));
	} catch (e) {
		return BackupSettings.parse({});
	}
};

export const writeBackupSettings = (dataDir: string, settings: BackupSettings) =>
	writeJson(getSettingsFile(dataDir), settings);

/* Folder and lock */

const getBackupDir = (context: BackupContext) => path.join(context.environment.RATOS_DATA_DIR, 'backups');

/** The bundles contain Moonraker's logins, so other users can't read them. */
const ensureBackupDir = async (context: BackupContext) => {
	const directory = getBackupDir(context);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	await chmod(directory, 0o700);
	return directory;
};

const getLockFile = (context: BackupContext) => path.join(getBackupDir(context), '.lock');

const isLocked = async (context: BackupContext) => {
	try {
		const file = getLockFile(context);
		const { mtimeMs } = await stat(file);
		const bootedAt = Date.now() - os.uptime() * SECOND;
		if (mtimeMs < bootedAt || Date.now() - mtimeMs > HOUR) {
			return false;
		}
		const pid = Number(await readFile(file, 'utf-8'));
		if (!(pid > 0)) {
			return true; // being written
		}
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return getErrorCode(e) === 'EPERM';
	}
};

/** Whether a backup is being made or restored, by any process. */
export const isBackupRunning = isLocked;

const withLock = async <T>(context: BackupContext, fn: () => Promise<T>): Promise<T> => {
	const directory = await ensureBackupDir(context);
	const file = getLockFile(context);
	if (existsSync(file) && !(await isLocked(context))) {
		await rm(file, { force: true });
	}
	try {
		await writeFile(file, String(process.pid), { flag: 'wx' });
	} catch (e) {
		if (getErrorCode(e) === 'EEXIST') {
			throw new Error('Another backup is being made or restored. Wait for it to finish and try again.');
		}
		throw e;
	}
	try {
		// Left behind when the printer lost power.
		for (const name of (await readdir(directory)).filter((n) => n.startsWith(TEMPORARY_PREFIX))) {
			const info = await lstatOrNull(path.join(directory, name));
			if (info != null && Date.now() - info.mtimeMs > 24 * HOUR) {
				await rm(path.join(directory, name), { recursive: true, force: true });
			}
		}
		return await fn();
	} finally {
		await rm(file, { force: true });
	}
};

/** Runs `fn` with a path in the backup folder that is removed afterwards. Nothing exists there yet. */
export const withTemporaryPath = async <T>(context: BackupContext, fn: (temporary: string) => Promise<T>) => {
	const temporary = path.join(await ensureBackupDir(context), `${TEMPORARY_PREFIX}${randomUUID()}`);
	try {
		return await fn(temporary);
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
};

/* Files */

/**
 * Copies regular files. Links, `.git` and git checkouts are left alone on both sides: they belong to
 * RatOS or to Moonraker's update manager, and writing through a link would change what it points to.
 *
 * Returns the files that didn't exist before.
 */
const copyTree = async (from: string, to: string): Promise<string[]> => {
	const created: string[] = [];
	await mkdir(to, { recursive: true });
	for (const entry of await readdir(from, { withFileTypes: true })) {
		const source = path.join(from, entry.name);
		const target = path.join(to, entry.name);
		const existing = await lstatOrNull(target);
		if (entry.name === '.git') {
			continue;
		}
		if (entry.isDirectory()) {
			const isCheckout = [source, target].some((directory) => existsSync(path.join(directory, '.git')));
			if (!isCheckout && (existing == null || existing.isDirectory())) {
				created.push(...(await copyTree(source, target)));
			}
		} else if (entry.isFile() && (existing == null || existing.isFile())) {
			const temporary = `${target}.${randomUUID()}.tmp`;
			try {
				await copyFile(source, temporary);
				await rename(temporary, target);
			} catch (e) {
				await rm(temporary, { force: true });
				if (getErrorCode(e) === 'ENOENT') {
					continue; // deleted in the meantime
				}
				throw e;
			}
			if (existing == null) {
				created.push(target);
			}
		}
	}
	return created;
};

/** What RatOS generated the configuration from, and the last versions it generated. */
const copyRatosSettings = async (from: string, to: string) => {
	const created: string[] = [];
	await mkdir(to, { recursive: true });
	for (const entry of await readdir(from, { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.startsWith('last-')) {
			continue;
		}
		const target = path.join(to, entry.name);
		const existing = await lstatOrNull(target);
		if (existing == null || existing.isFile()) {
			await copyFile(path.join(from, entry.name), target);
			if (existing == null) {
				created.push(target);
			}
		}
	}
	return created;
};

const tar = async (...args: string[]) => {
	try {
		const { stdout } = await promisify(execFile)('tar', args, {
			env: { ...process.env, LC_ALL: 'C' },
			maxBuffer: 64 * 1024 ** 2,
		});
		return stdout;
	} catch (e) {
		const reason = (e as { stderr?: string }).stderr?.trim().split('\n')[0];
		throw new Error(reason || (e instanceof Error ? e.message : String(e)));
	}
};

/** Unpacks a bundle, which may be an uploaded one that wasn't made by RatOS, and checks its contents. */
const extractBundle = async (bundle: string, directory: string) => {
	let listing: string;
	try {
		listing = await tar('--numeric-owner', '-tvzf', bundle);
	} catch (e) {
		throw new Error(`This is not a RatOS backup, or it is damaged. (${e instanceof Error ? e.message : e})`);
	}
	let bytes = 0;
	for (const line of listing.split('\n').filter((l) => l !== '')) {
		if (!/^[-d]/.test(line)) {
			throw new Error('This is not a RatOS backup: it contains links or special files.');
		}
		bytes += Number(line.split(/\s+/)[2]);
	}
	if (!(bytes <= MAX_CONTENT_BYTES)) {
		throw new Error('The contents of this backup are too large.');
	}
	await mkdir(directory, { recursive: true, mode: 0o700 });
	await tar('-xzf', bundle, '-C', directory, '--no-same-owner', '--no-same-permissions');

	const manifest = await readManifest(async () => await readFile(path.join(directory, MANIFEST), 'utf-8'));
	for (const required of [CONFIG, SETTINGS, DATABASE]) {
		if (!existsSync(path.join(directory, required))) {
			throw new Error(`This backup is incomplete: ${required} is missing.`);
		}
	}
	const handle = await open(path.join(directory, DATABASE));
	try {
		const { buffer } = await handle.read(Buffer.alloc(16), 0, 16, 0);
		if (buffer.toString('latin1') !== 'SQLite format 3\0') {
			throw new Error('The database in this backup is damaged.');
		}
	} finally {
		await handle.close();
	}
	return manifest;
};

const readManifest = async (read: () => Promise<string>): Promise<BackupManifest> => {
	let manifest: BackupManifest;
	try {
		manifest = BackupManifest.parse(JSON.parse(await read()));
	} catch (e) {
		throw new Error('This is not a RatOS backup: its manifest.json is missing or invalid.');
	}
	if (manifest.format > BACKUP_FORMAT) {
		throw new Error('This backup was made by a newer RatOS version. Update RatOS, then restore it.');
	}
	return manifest;
};

/* Moonraker */

const moonraker = async (context: BackupContext, method: 'GET' | 'POST', endpoint: string, timeoutMs = 5 * MINUTE) =>
	(await requestJson('Moonraker', method, `${context.moonrakerUrl}${endpoint}`, timeoutMs)).result;

/** Moonraker restarts a moment after it answered, so one answer doesn't mean it is back. */
const waitForMoonraker = async (context: BackupContext) => {
	const deadline = Date.now() + context.waitMs;
	for (let answers = 0; answers < 3; ) {
		await sleep(context.pollMs);
		try {
			await moonraker(context, 'GET', '/server/info', 5 * SECOND);
			answers += 1;
		} catch (e) {
			answers = 0;
			if (Date.now() > deadline) {
				throw e;
			}
		}
	}
};

const assertCanRestore = async (context: BackupContext) => {
	const updater = await readUpdaterState(context.environment.RATOS_DATA_DIR);
	if (updater?.status === 'running' && !isInterrupted(updater)) {
		throw new Error('RatOS is being updated. Wait for it to finish, then restore the backup.');
	}
	let state: unknown;
	try {
		state = (await moonraker(context, 'GET', '/printer/objects/query?print_stats', 30 * SECOND))?.status?.print_stats
			?.state;
	} catch (e) {
		// Moonraker answers with an error while Klipper is offline, and then nothing is printing.
		if (!(e instanceof HttpError)) {
			throw e;
		}
	}
	if (state === 'printing' || state === 'paused') {
		throw new Error(`The printer is ${state}. Wait for the print to finish or cancel it, then restore the backup.`);
	}
};

const moveFile = async (from: string, to: string) => {
	try {
		await rename(from, to);
	} catch (e) {
		if (getErrorCode(e) !== 'EXDEV') {
			throw e;
		}
		await copyFile(from, to);
		await unlink(from);
	}
};

/** Returns the folder Moonraker keeps database backups in, the only one it restores from. */
const backUpDatabase = async (context: BackupContext, target: string) => {
	const filename = `ratos-${randomUUID()}.db`;
	const result = await moonraker(context, 'POST', `/server/database/backup?filename=${filename}`);
	const file = result?.backup_path;
	if (typeof file !== 'string' || path.basename(file) !== filename) {
		throw new Error('Moonraker did not say where it saved the database.');
	}
	await moveFile(file, target);
	return path.dirname(file);
};

/* Backups */

export interface Backup {
	name: string;
	kind: BackupKind;
	createdAt: number;
	size: number;
}

/** Newest first. */
export const listBackups = async (context: BackupContext): Promise<Backup[]> => {
	const directory = getBackupDir(context);
	const names = await readdir(directory).catch((e) => {
		if (getErrorCode(e) === 'ENOENT') {
			return [];
		}
		throw e;
	});
	const backups: Backup[] = [];
	for (const name of names) {
		const kind = getBackupKind(name);
		const info = kind && (await lstatOrNull(path.join(directory, name)));
		if (info?.isFile()) {
			backups.push({ name, kind: kind!, createdAt: info.mtimeMs, size: info.size });
		}
	}
	return backups.sort((a, b) => b.createdAt - a.createdAt || b.name.localeCompare(a.name));
};

export const getBackupPath = (context: BackupContext, name: string) => {
	const file = path.join(getBackupDir(context), BackupName.parse(name));
	if (!existsSync(file)) {
		throw new Error('This backup does not exist anymore.');
	}
	return file;
};

export const openBackup = async (context: BackupContext, name: string) => {
	const file = getBackupPath(context, name);
	return { stream: createReadStream(file), size: (await stat(file)).size };
};

export const getBackupManifest = (context: BackupContext, name: string) => {
	const file = getBackupPath(context, name);
	return readManifest(() => tar('-xzOf', file, MANIFEST));
};

export const deleteBackup = async (context: BackupContext, name: string) => await unlink(getBackupPath(context, name));

/** Moves a finished bundle into place and returns its name. */
const publish = async (context: BackupContext, bundle: string, kind: BackupKind) => {
	const now = new Date();
	const pad = (value: number) => String(value).padStart(2, '0');
	const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
	const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
	const base = `ratos-backup-${date}-${time}-${kind}`;
	let name = `${base}.tar.gz`;
	for (let i = 2; existsSync(path.join(getBackupDir(context), name)); i++) {
		name = `${base}-${i}.tar.gz`;
	}
	await chmod(bundle, 0o600);
	await rename(bundle, path.join(getBackupDir(context), name));
	return name;
};

const prune = async (context: BackupContext, protectedName?: string) => {
	const { keep } = await readBackupSettings(context.environment.RATOS_DATA_DIR);
	const own = (await listBackups(context)).filter((b) => b.kind !== 'upload');
	for (const backup of own.slice(keep).filter((b) => b.name !== protectedName)) {
		await rm(path.join(getBackupDir(context), backup.name), { force: true });
	}
};

const create = (context: BackupContext, kind: BackupKind, protectedName?: string) =>
	withTemporaryPath(context, async (temporary) => {
		const { KLIPPER_CONFIG_PATH, RATOS_DATA_DIR } = context.environment;
		const contents = path.join(temporary, 'contents');
		await mkdir(contents, { recursive: true, mode: 0o700 });
		const manifest: BackupManifest = {
			format: BACKUP_FORMAT,
			createdAt: Date.now(),
			kind,
			hostname: os.hostname(),
			ratosVersion: await getReleaseVersion(),
		};
		await writeJson(path.join(contents, MANIFEST), manifest);
		const databaseDir = await backUpDatabase(context, path.join(contents, DATABASE));
		await copyTree(KLIPPER_CONFIG_PATH, path.join(contents, CONFIG));
		await copyRatosSettings(RATOS_DATA_DIR, path.join(contents, SETTINGS));
		const bundle = path.join(temporary, 'bundle.tar.gz');
		// The manifest comes first, so that it can be read without unpacking everything.
		await tar('-czf', bundle, '-C', contents, MANIFEST, DATABASE, SETTINGS, CONFIG);
		const name = await publish(context, bundle, kind);
		await prune(context, protectedName);
		return { name, databaseDir };
	});

/** Backs up Moonraker's database, the configuration folder and RatOS's printer settings. Returns the name. */
export const createBackup = async (context: BackupContext, kind: BackupKind) =>
	(await withLock(context, () => create(context, kind))).name;

/** Adds a bundle from elsewhere. Takes the file away. */
export const importBackup = (context: BackupContext, bundle: string) =>
	withTemporaryPath(context, async (temporary) => {
		await extractBundle(bundle, temporary);
		return await publish(context, bundle, 'upload');
	});

/**
 * Puts back what is in a bundle and restarts Moonraker and Klipper. Files the bundle doesn't contain
 * are kept. The current state is backed up first, and its name is returned.
 */
export const restoreBackup = (context: BackupContext, name: string) =>
	withLock(context, () =>
		withTemporaryPath(context, async (temporary) => {
			const { KLIPPER_CONFIG_PATH, RATOS_DATA_DIR } = context.environment;
			await assertCanRestore(context);
			const contents = path.join(temporary, 'contents');
			await extractBundle(getBackupPath(context, name), contents);
			const { name: safetyBackup, databaseDir } = await create(context, 'restore', name);
			const previous = path.join(temporary, 'previous');
			await extractBundle(getBackupPath(context, safetyBackup), previous);

			const created: string[] = [];
			const putBack = async (from: string) => [
				...(await copyTree(path.join(from, CONFIG), KLIPPER_CONFIG_PATH)),
				...(await copyRatosSettings(path.join(from, SETTINGS), RATOS_DATA_DIR)),
			];
			const database = path.join(databaseDir, `ratos-${randomUUID()}.db`);
			try {
				created.push(...(await putBack(contents)));
				await moveFile(path.join(contents, DATABASE), database);
				// Moonraker checks the database before it replaces its own, and then restarts.
				await moonraker(context, 'POST', `/server/database/restore?filename=${path.basename(database)}`).catch((e) => {
					// It can restart before it has answered.
					if (!(e instanceof ConnectionError)) {
						throw e;
					}
				});
			} catch (e) {
				await putBack(previous);
				await Promise.all(created.map((file) => rm(file, { force: true })));
				throw new Error(
					`The backup could not be restored, so the configuration was put back as it was. ${e instanceof Error ? e.message : e}`,
				);
			} finally {
				await rm(database, { force: true });
			}
			try {
				await waitForMoonraker(context);
				await moonraker(context, 'POST', '/machine/services/restart?service=klipper', MINUTE);
			} catch (e) {
				throw new Error(
					`The backup was restored, but Moonraker or Klipper did not restart. Restart the printer. (${e instanceof Error ? e.message : e})`,
				);
			}
			return safetyBackup;
		}),
	);

/* Scheduled backups */

export interface ScheduledBackupResult {
	at: number;
	error: string | null;
}

const getScheduledResultFile = (context: BackupContext) => path.join(getBackupDir(context), 'last-scheduled.json');

/** Like createBackup, and remembers how it went for the System Status page. */
export const createScheduledBackup = async (context: BackupContext) => {
	let error: string | null = null;
	try {
		return await createBackup(context, 'scheduled');
	} catch (e) {
		error = e instanceof Error ? e.message : String(e);
		throw e;
	} finally {
		await ensureBackupDir(context);
		await writeJson(getScheduledResultFile(context), { at: Date.now(), error } satisfies ScheduledBackupResult);
	}
};

export const readScheduledBackupResult = async (context: BackupContext): Promise<ScheduledBackupResult | null> => {
	try {
		return JSON.parse(await readFile(getScheduledResultFile(context), 'utf-8'));
	} catch (e) {
		return null;
	}
};
