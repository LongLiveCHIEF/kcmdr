import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { getAttentionItems } from '@/helpers/system-status';
import { createBackup, isBackupRunning, readBackupSettings, type BackupContext } from '@/server/helpers/backups';
import {
	getConfiguratorStatus,
	getRepoStatus,
	parsePinnedCommit,
	type ComponentStatus,
} from '@/server/helpers/component-status';
import type { SystemStatus } from '@/server/helpers/system-status';
import { getReleaseVersion } from '@/server/helpers/version';
import type { UpdaterStep, UpdaterStepId } from '@/zods/updater';
import { ConnectionError, HttpError, requestJson } from '@/server/helpers/json-request';
import { Progress } from '@/cli/updater/progress';

const SECOND = 1000;
const MINUTE = 60 * SECOND;

export interface UpdaterOptions {
	environment: {
		KLIPPER_CONFIG_PATH: string;
		KLIPPER_DIR: string;
		MOONRAKER_DIR: string;
		RATOS_CONFIGURATION_PATH: string;
		RATOS_DATA_DIR: string;
	};
	moonrakerUrl: string;
	configuratorUrl: string;
	/** Time between attempts while waiting for a service. */
	pollMs: number;
	/** How long to keep waiting for a service. */
	waitMs: number;
}

/** `handoff`: a new release was installed, and its updater has to finish the run. */
export type UpdaterResult = 'succeeded' | 'failed' | 'handoff';

type StepResult = Pick<UpdaterStep, 'status' | 'message'> & { changed?: boolean };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const UpdateStatus = z.object({
	busy: z.boolean(),
	version_info: z.record(
		z.object({ remote_version: z.string().optional(), remote_hash: z.string().optional() }).passthrough(),
	),
});
const PrintStats = z.object({
	status: z.object({ print_stats: z.object({ state: z.string().optional() }).optional() }),
});
const ServerInfo = z.object({ klippy_state: z.string() });
const FlashReport = z.object({
	flashResults: z.array(
		z.object({
			board: z.object({ name: z.string(), manufacturer: z.string() }),
			result: z.enum(['success', 'error']),
			message: z.string(),
		}),
	),
});

class Updater {
	constructor(
		private readonly options: UpdaterOptions,
		private readonly progress: Progress,
	) {}

	async run(): Promise<UpdaterResult> {
		await this.step('check', () => this.check());
		await this.step('backup', () => this.backUp());
		await this.step('configurator', () => this.updateConfigurator());
		if (this.progress.step('configurator').changed && !this.progress.resumed) {
			return 'handoff';
		}
		await this.step('kalico', () => this.updateRepo('klipper', 'Kalico', this.options.environment.KLIPPER_DIR));
		await this.step('moonraker', () =>
			this.updateRepo('moonraker', 'Moonraker', this.options.environment.MOONRAKER_DIR),
		);
		await this.step('firmware', () => this.flashBoards());
		await this.step('verify', () => this.verify());
		return 'succeeded';
	}

	private async step(id: UpdaterStepId, fn: () => Promise<StepResult>) {
		const { status } = this.progress.step(id);
		if (status !== 'pending' && status !== 'running') {
			return; // finished before the handoff
		}
		this.progress.set(id, { status: 'running' });
		this.progress.set(id, { changed: false, ...(await fn()) });
	}

	private async moonraker<T extends z.ZodTypeAny>(
		method: 'GET' | 'POST',
		endpoint: string,
		schema: T,
		timeoutMs = 30 * SECOND,
	): Promise<z.output<T>> {
		const answer = await requestJson('Moonraker', method, `${this.options.moonrakerUrl}${endpoint}`, timeoutMs);
		return z.object({ result: schema }).parse(answer).result;
	}

	private async configurator(method: 'GET' | 'POST', procedure: string, timeoutMs: number): Promise<unknown> {
		const url = `${this.options.configuratorUrl}/api/trpc/${procedure}`;
		const answer = await requestJson('The RatOS Configurator', method, url, timeoutMs);
		return z.object({ result: z.object({ data: z.unknown() }) }).parse(answer).result.data;
	}

	/** Runs `fn` until it returns a value, for as long as it returns null or throws a `retryable` error. */
	private async waitFor<T>(fn: () => Promise<T | null>, retryable: (e: unknown) => boolean): Promise<T | null> {
		const deadline = Date.now() + this.options.waitMs;
		for (;;) {
			try {
				const result = await fn();
				if (result != null) {
					return result;
				}
				if (Date.now() > deadline) {
					return null;
				}
			} catch (e) {
				if (!retryable(e) || Date.now() > deadline) {
					throw e;
				}
			}
			await sleep(this.options.pollMs);
		}
	}

	/** Moonraker restarts itself a moment after it answered an update, so one answer doesn't mean it stays up. */
	private async waitForMoonraker() {
		let answers = 0;
		const settled = await this.waitFor(
			async () => {
				try {
					await this.moonraker('GET', '/server/info', ServerInfo, 5 * SECOND);
				} catch (e) {
					answers = 0;
					throw e;
				}
				answers += 1;
				return answers >= 3 ? true : null;
			},
			() => true,
		);
		if (!settled) {
			throw new Error('Moonraker keeps restarting. Check its log.');
		}
	}

	private async assertPrinterIsIdle() {
		let state: string | undefined;
		try {
			const result = await this.moonraker('GET', '/printer/objects/query?print_stats', PrintStats);
			state = result.status.print_stats?.state;
		} catch (e) {
			// Moonraker answers with an error while Klipper is offline, and then nothing is printing.
			if (!(e instanceof HttpError)) {
				throw e;
			}
		}
		if (state === 'printing' || state === 'paused') {
			throw new Error(`The printer is ${state}. Wait for the print to finish or cancel it, then update again.`);
		}
	}

	/** Makes Moonraker look for updates. It refuses while it is starting up, so keep asking. */
	private async refresh(name: string) {
		const result = await this.waitFor(
			async () => {
				await this.assertPrinterIsIdle();
				return await this.moonraker(
					'POST',
					`/machine/update/refresh?name=${encodeURIComponent(name)}`,
					UpdateStatus,
					5 * MINUTE,
				);
			},
			(e) => e instanceof ConnectionError || (e instanceof HttpError && e.status === 503),
		);
		const info = result?.version_info[name];
		if (info == null) {
			throw new Error(`Moonraker has no update manager entry for ${name}.`);
		}
		return info;
	}

	/** Has Moonraker install an update. Callers have to check what is installed afterwards. */
	private async install(endpoint: string) {
		await this.assertPrinterIsIdle();
		try {
			await this.moonraker('POST', endpoint, z.unknown(), 30 * MINUTE);
		} catch (e) {
			// Moonraker can restart before it has answered.
			if (!(e instanceof ConnectionError)) {
				throw e;
			}
		}
		await this.waitForMoonraker();
	}

	private async check(): Promise<StepResult> {
		await this.waitForMoonraker();
		await this.assertPrinterIsIdle();
		const { busy } = await this.moonraker('GET', '/machine/update/status', UpdateStatus);
		if (busy) {
			throw new Error('Moonraker is already installing an update. Wait for it to finish, then update again.');
		}
		if (await isBackupRunning(this.backupContext)) {
			throw new Error('A backup is being made or restored. Wait for it to finish, then update again.');
		}
		return { status: 'done', message: null };
	}

	private get backupContext(): BackupContext {
		const { environment, moonrakerUrl, pollMs, waitMs } = this.options;
		return { environment, moonrakerUrl, pollMs, waitMs };
	}

	private async backUp(): Promise<StepResult> {
		const { beforeUpdate } = await readBackupSettings(this.options.environment.RATOS_DATA_DIR);
		if (!beforeUpdate) {
			return { status: 'skipped', message: 'Backing up before updating is turned off.' };
		}
		try {
			return { status: 'done', message: `Saved ${await createBackup(this.backupContext, 'update')}.` };
		} catch (e) {
			throw new Error(
				`Could not make a backup, so nothing was updated. To update without one, turn off "Back up before updating". (${e instanceof Error ? e.message : e})`,
			);
		}
	}

	private async updateConfigurator(): Promise<StepResult> {
		const installed = await getReleaseVersion();
		if (installed == null) {
			throw new Error('RatOS was not installed from a release, so it can not be updated.');
		}
		const available = (await this.refresh('ratos-configurator')).remote_version ?? null;
		const { state } = getConfiguratorStatus(installed, available);
		if (state === 'unknown') {
			throw new Error(
				"Could not find the latest RatOS release. Check the printer's internet connection, then update again.",
			);
		}
		if (state !== 'outdated') {
			return { status: 'done', message: `RatOS ${installed} is the latest release.` };
		}
		this.progress.set('configurator', { message: `Installing RatOS ${available}` });
		await this.install('/machine/update/client?name=ratos-configurator');
		const updated = await getReleaseVersion();
		if (updated !== available) {
			throw new Error(`RatOS ${available} was not installed, ${updated ?? 'no version'} is. Check Moonraker's log.`);
		}
		return { status: 'done', message: `Updated from ${installed} to ${updated}.`, changed: true };
	}

	private async updateRepo(name: 'klipper' | 'moonraker', label: string, directory: string): Promise<StepResult> {
		await this.waitForMoonraker();
		const pin = parsePinnedCommit(
			await readFile(path.join(this.options.environment.RATOS_CONFIGURATION_PATH, 'moonraker.conf'), 'utf-8'),
			name,
		);
		if (pin == null) {
			return { status: 'skipped', message: `This RatOS version doesn't expect a specific ${label} version.` };
		}
		const getResult = (status: ComponentStatus): StepResult | null => {
			switch (status.state) {
				case 'current':
					return { status: 'done', message: `${label} ${status.installed} is up to date.` };
				case 'ahead':
					return { status: 'skipped', message: `${label} is newer than this RatOS version expects, so it was kept.` };
				case 'diverged':
					if (name === 'klipper') {
						throw new Error(
							`${label} is on a different version history than this RatOS version expects. Run \`ratos doctor\` over SSH, then update again.`,
						);
					}
					// Nothing later depends on the Moonraker version.
					return {
						status: 'warning',
						message: `${label} is on a different version history than this RatOS version expects, so it was kept.`,
					};
				default:
					return null;
			}
		};
		const before = await getRepoStatus(directory, pin);
		if (before.installed == null) {
			throw new Error(`Could not read the installed ${label} version.`);
		}
		const early = getResult(before);
		if (early) {
			return early;
		}

		let info = await this.refresh(name);
		// The expected commit may only have been downloaded by the refresh.
		const downloaded = await getRepoStatus(directory, pin);
		const result = getResult(downloaded);
		if (result) {
			return result;
		}
		if (downloaded.state !== 'outdated') {
			throw new Error(
				`Could not download ${label} ${pin.slice(0, 8)}. Check the printer's internet connection, then update again.`,
			);
		}
		if (!info.remote_hash?.startsWith(pin)) {
			// Moonraker still uses the version it read from its configuration before RatOS was updated.
			await this.assertPrinterIsIdle();
			await this.moonraker('POST', '/machine/services/restart?service=moonraker', z.unknown()).catch((e) => {
				if (!(e instanceof ConnectionError)) {
					throw e;
				}
			});
			await sleep(this.options.pollMs);
			await this.waitForMoonraker();
			info = await this.refresh(name);
			if (!info.remote_hash?.startsWith(pin)) {
				throw new Error(
					`Moonraker is not set to install the ${label} version this RatOS version expects. Check for an [update_manager ${name}] section in your moonraker.conf.`,
				);
			}
		}
		this.progress.set(name === 'klipper' ? 'kalico' : 'moonraker', {
			message: `Installing ${label} ${downloaded.expected}`,
		});
		await this.install(`/machine/update/${name}`);
		const after = await getRepoStatus(directory, pin);
		if (after.state !== 'current') {
			throw new Error(`${label} ${downloaded.expected} was not installed. Check Moonraker's log.`);
		}
		return {
			status: 'done',
			message: `Updated ${label} from ${before.installed} to ${after.installed}.`,
			changed: true,
		};
	}

	/** Waits until Klipper has started, successfully or not. Returns null if it doesn't. */
	private waitForKlipper() {
		return this.waitFor(
			async () => {
				const { klippy_state } = await this.moonraker('GET', '/server/info', ServerInfo);
				return ['ready', 'error', 'shutdown'].includes(klippy_state) ? klippy_state : null;
			},
			() => true,
		);
	}

	/** Both sides come from the same release, so the answer isn't validated. */
	private async getSystemStatus() {
		const status = await this.waitFor(
			() => this.configurator('GET', 'systemStatus', 30 * SECOND),
			() => true,
		);
		return status as SystemStatus;
	}

	private hasPrinterSettings() {
		return existsSync(path.join(this.options.environment.RATOS_DATA_DIR, 'last-printer-settings.json'));
	}

	private async flashBoards(): Promise<StepResult> {
		if (!this.hasPrinterSettings()) {
			return { status: 'skipped', message: 'The printer has not been set up yet.' };
		}
		await this.waitForMoonraker();
		await this.waitForKlipper();
		const { boards } = await this.getSystemStatus();
		const kalicoChanged = this.progress.step('kalico').changed;
		if (boards == null && !kalicoChanged) {
			return {
				status: 'warning',
				message: 'Klipper is not connected, so the board firmware could not be checked. No boards were flashed.',
			};
		}
		const needsFlash =
			boards == null ||
			boards.some((b) => b.canAutoFlash && (b.state === 'outdated' || (b.state === 'unknown' && kalicoChanged)));
		if (!needsFlash) {
			return { status: 'done', message: 'No boards had to be flashed.' };
		}
		await this.assertPrinterIsIdle();
		this.progress.set('firmware', { message: 'Flashing boards. Do not turn off the printer.' });
		const { flashResults } = FlashReport.parse(
			await this.configurator('POST', 'mcu.flashAllConnected', 30 * MINUTE).catch((e) => {
				// Never flash again automatically, the first attempt may still be running.
				throw new Error(`Could not flash the boards: ${e instanceof Error ? e.message : e}`);
			}),
		);
		const failures = flashResults.filter((r) => r.result === 'error');
		if (failures.length > 0) {
			throw new Error(
				failures.map((r) => `${r.board.manufacturer} ${r.board.name} was not flashed: ${r.message}`).join('\n'),
			);
		}
		if (flashResults.length === 0) {
			return { status: 'warning', message: 'Found no connected boards to flash.' };
		}
		const names = flashResults.map((r) => `${r.board.manufacturer} ${r.board.name}`);
		return { status: 'done', message: `Flashed ${names.join(', ')}.`, changed: true };
	}

	private async verify(): Promise<StepResult> {
		const problems: string[] = [];
		await this.waitForMoonraker();
		// Klipper can't start before the printer has been set up.
		if (this.hasPrinterSettings()) {
			const klipper = await this.waitForKlipper();
			if (klipper !== 'ready') {
				problems.push('Klipper did not start correctly. Check Mainsail for its error message.');
			}
		}
		const status = await this.getSystemStatus();
		problems.push(...getAttentionItems(status));
		for (const board of status.boards ?? []) {
			if (board.state === 'outdated' && !board.canAutoFlash) {
				problems.push(`${board.boardName ?? board.section} has to be flashed manually.`);
			}
		}
		return problems.length > 0
			? { status: 'warning', message: problems.join(' ') }
			: { status: 'done', message: 'Everything matches this RatOS version.' };
	}
}

export const runUpdater = async (options: UpdaterOptions, progress: Progress): Promise<UpdaterResult> => {
	try {
		const result = await new Updater(options, progress).run();
		if (result === 'handoff') {
			progress.handOver();
		} else {
			progress.succeed();
		}
		return result;
	} catch (e) {
		progress.fail(e instanceof Error ? e.message : String(e));
		return 'failed';
	}
};
