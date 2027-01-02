import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { isInterrupted, readUpdaterState } from '@/server/helpers/updater-state';
import { Progress } from '@/cli/updater/progress';
import { runUpdater, type UpdaterOptions } from '@/cli/updater/run';

type Handler = (url: URL, response: http.ServerResponse) => unknown;
type Repo = { directory: string; old: string; pin: string };

const git = (directory: string, ...args: string[]) =>
	execFileSync('git', ['-C', directory, '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args])
		.toString()
		.trim();

const createRepo = (directory: string): Repo => {
	mkdirSync(directory);
	git(directory, 'init', '-q', '-b', 'main');
	const commit = (message: string) => {
		git(directory, 'commit', '-q', '--allow-empty', '-m', message);
		return git(directory, 'rev-parse', 'HEAD');
	};
	const old = commit('old');
	const pin = commit('pinned');
	return { directory, old, pin };
};

const board = (state: string, canAutoFlash = true) => ({
	section: 'mcu',
	boardName: 'BTT Octopus',
	firmwareVersion: 'v1',
	state,
	canAutoFlash,
});

// Every test creates git repositories, which is slow on a busy machine.
vi.setConfig({ testTimeout: 30 * 1000 });

/** Runs the real updater against real repositories, and fake Moonraker and configurator servers. */
describe('updater', () => {
	let root: string;
	let options: UpdaterOptions;
	let kalico: Repo;
	let moonraker: Repo;
	let servers: http.Server[];
	let calls: string[];
	let printer: {
		available: string;
		printState: string;
		klippyState: string;
		busy: boolean;
		startingUp: number;
		/** The Kalico commit Moonraker read from its configuration. */
		loadedPin: string;
		pinAfterRestart: string;
		boards: ReturnType<typeof board>[] | null;
		flashResults: unknown[];
		installsReleases: boolean;
		backupError: string | null;
	};

	const dataDir = () => options.environment.RATOS_DATA_DIR;
	const writeRelease = (version: string) =>
		writeFileSync(path.join(root, 'release_info.json'), JSON.stringify({ version }));
	const serve = async (handler: Handler) => {
		const server = http.createServer((request, response) => {
			const url = new URL(request.url!, 'http://localhost');
			if (request.method === 'POST') {
				calls.push(url.pathname + url.search);
			}
			const result = handler(url, response);
			if (result !== undefined) {
				response.end(JSON.stringify({ result }));
			}
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	};
	const error = (response: http.ServerResponse, status: number, message: string) => {
		response.statusCode = status;
		response.end(JSON.stringify({ error: { code: status, message } }));
	};

	const setBackupBeforeUpdate = (beforeUpdate: boolean) =>
		writeFileSync(path.join(dataDir(), 'backup-settings.json'), JSON.stringify({ beforeUpdate }));

	const versions = () => ({
		busy: printer.busy,
		version_info: {
			'ratos-configurator': { remote_version: printer.available },
			klipper: { remote_hash: printer.loadedPin },
			moonraker: { remote_hash: moonraker.pin },
		},
	});

	const answerMoonraker: Handler = (url, response) => {
		switch (url.pathname) {
			case '/server/info':
				return { klippy_state: printer.klippyState };
			case '/printer/objects/query':
				return { status: { print_stats: { state: printer.printState } } };
			case '/server/database/backup': {
				if (printer.backupError) {
					return error(response, 500, printer.backupError);
				}
				const file = path.join(root, url.searchParams.get('filename')!);
				writeFileSync(file, 'SQLite format 3\0');
				return { backup_path: file };
			}
			case '/machine/update/status':
				return versions();
			case '/machine/update/refresh':
				if (printer.startingUp > 0) {
					printer.startingUp -= 1;
					return error(response, 503, 'Server is busy, cannot perform refresh');
				}
				return versions();
			case '/machine/services/restart':
				printer.loadedPin = printer.pinAfterRestart;
				return 'ok';
			case '/machine/update/client':
				if (printer.installsReleases) {
					writeRelease(printer.available);
				}
				return 'ok';
			case '/machine/update/klipper':
				git(kalico.directory, 'reset', '-q', '--hard', printer.loadedPin);
				return 'ok';
			case '/machine/update/moonraker':
				git(moonraker.directory, 'reset', '-q', '--hard', moonraker.pin);
				return void response.destroy(); // restarts before it answers
		}
		return error(response, 404, 'Not Found');
	};

	const answerConfigurator: Handler = (url, response) => {
		const current = { state: 'current', installed: '1', expected: '1' };
		if (url.pathname === '/api/trpc/systemStatus') {
			return {
				data: {
					configurator: current,
					kalico: current,
					moonraker: current,
					boards: printer.boards,
					boardsError: null,
				},
			};
		}
		if (url.pathname === '/api/trpc/mcu.flashAllConnected') {
			printer.boards = printer.boards?.map((b) => (b.canAutoFlash ? { ...b, state: 'current' } : b)) ?? null;
			return { data: { report: '', flashResults: printer.flashResults } };
		}
		return error(response, 404, 'Not Found');
	};

	const run = async () => {
		const progress = await Progress.open(dataDir(), () => {});
		const result = await runUpdater(options, progress);
		const state = (await readUpdaterState(dataDir()))!;
		return { result, state, steps: Object.fromEntries(state.steps.map((s) => [s.id, s])) };
	};

	beforeEach(async () => {
		root = await mkdtemp(path.join(os.tmpdir(), 'ratos-updater-'));
		servers = [];
		calls = [];
		kalico = createRepo(path.join(root, 'klipper'));
		moonraker = createRepo(path.join(root, 'moonraker'));
		const configuration = path.join(root, 'packages/configurator/configuration');
		mkdirSync(configuration, { recursive: true });
		writeFileSync(
			path.join(configuration, 'moonraker.conf'),
			`[update_manager klipper]\npinned_commit: ${kalico.pin}\n[update_manager moonraker]\npinned_commit: ${moonraker.pin}\n`,
		);
		vi.stubEnv('RATOS_SCRIPT_DIR', path.join(root, 'packages/configurator/src/scripts'));
		writeRelease('3.0.0');
		printer = {
			available: '3.0.0',
			printState: 'standby',
			klippyState: 'ready',
			busy: false,
			startingUp: 0,
			loadedPin: kalico.pin,
			pinAfterRestart: kalico.pin,
			boards: [board('current')],
			flashResults: [{ board: { name: 'Octopus', manufacturer: 'BTT' }, result: 'success', message: '' }],
			installsReleases: true,
			backupError: null,
		};
		options = {
			environment: {
				KLIPPER_CONFIG_PATH: path.join(root, 'config'),
				KLIPPER_DIR: kalico.directory,
				MOONRAKER_DIR: moonraker.directory,
				RATOS_CONFIGURATION_PATH: configuration,
				RATOS_DATA_DIR: path.join(root, 'data'),
			},
			moonrakerUrl: await serve(answerMoonraker),
			configuratorUrl: await serve(answerConfigurator),
			pollMs: 5,
			waitMs: 1000,
		};
		mkdirSync(path.join(root, 'config'));
		mkdirSync(dataDir());
		setBackupBeforeUpdate(false);
		writeFileSync(path.join(dataDir(), 'last-printer-settings.json'), '{}');
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		servers.forEach((server) => server.close());
		rmSync(root, { recursive: true, force: true });
	});

	test('installs and flashes nothing when everything matches', async () => {
		const { result, state } = await run();
		expect(result).toBe('succeeded');
		expect(state.steps.map((s) => s.status)).toEqual(['done', 'skipped', 'done', 'done', 'done', 'done', 'done']);
		expect(state.steps.some((s) => s.changed)).toBe(false);
		expect(calls).toEqual(['/machine/update/refresh?name=ratos-configurator']);
	});

	test('hands over to the new release, which updates the rest and flashes', async () => {
		printer.available = '3.1.0';
		git(kalico.directory, 'reset', '-q', '--hard', kalico.old);
		git(moonraker.directory, 'reset', '-q', '--hard', moonraker.old);
		const first = await run();
		expect(first.result).toBe('handoff');
		expect(first.state).toMatchObject({ status: 'running', handoff: true });
		expect(git(kalico.directory, 'rev-parse', 'HEAD')).toBe(kalico.old);

		calls = [];
		printer.startingUp = 2;
		printer.boards = [board('outdated')];
		const second = await run();
		expect(second.result).toBe('succeeded');
		expect(second.state.runId).toBe(first.state.runId);
		expect(second.state.handoff).toBe(false);
		expect(second.steps.configurator.message).toBe('Updated from 3.0.0 to 3.1.0.');
		expect(git(kalico.directory, 'rev-parse', 'HEAD')).toBe(kalico.pin);
		expect(git(moonraker.directory, 'rev-parse', 'HEAD')).toBe(moonraker.pin);
		expect(calls.filter((c) => !c.includes('refresh'))).toEqual([
			'/machine/update/klipper',
			'/machine/update/moonraker',
			'/api/trpc/mcu.flashAllConnected',
		]);
	});

	test('makes one backup before it installs anything', async () => {
		setBackupBeforeUpdate(true);
		printer.available = '3.1.0';
		const { steps } = await run();
		expect(steps.backup).toMatchObject({ status: 'done', message: expect.stringContaining('-update.tar.gz') });
		expect(calls[0]).toContain('/server/database/backup');
		await run(); // continues after the handoff
		expect(calls.filter((c) => c.includes('/backup'))).toHaveLength(1);
	});

	test('installs nothing when the backup fails', async () => {
		setBackupBeforeUpdate(true);
		printer.available = '3.1.0';
		printer.backupError = 'disk full';
		const { result, steps } = await run();
		expect(result).toBe('failed');
		expect(steps.backup).toMatchObject({ status: 'failed', message: expect.stringContaining('disk full') });
		expect(calls.some((c) => c.includes('/machine/update'))).toBe(false);
	});

	test('restarts Moonraker when it still has the previous pin loaded', async () => {
		git(kalico.directory, 'reset', '-q', '--hard', kalico.old);
		printer.loadedPin = kalico.old;
		expect((await run()).result).toBe('succeeded');
		expect(calls).toContain('/machine/services/restart?service=moonraker');
		expect(git(kalico.directory, 'rev-parse', 'HEAD')).toBe(kalico.pin);
	});

	test('does not install Kalico when Moonraker is set to another version', async () => {
		git(kalico.directory, 'reset', '-q', '--hard', kalico.old);
		printer.loadedPin = printer.pinAfterRestart = kalico.old;
		const { result, state } = await run();
		expect(result).toBe('failed');
		expect(state.error).toContain('your moonraker.conf');
		expect(calls).not.toContain('/machine/update/klipper');
	});

	test.each(['printing', 'paused'])('changes nothing while %s', async (state) => {
		printer.printState = state;
		printer.available = '3.1.0';
		const { result, steps } = await run();
		expect(result).toBe('failed');
		expect(steps.check).toMatchObject({ status: 'failed', message: expect.stringContaining(`printer is ${state}`) });
		expect(calls).toEqual([]);
	});

	test('changes nothing while Moonraker is busy', async () => {
		printer.busy = true;
		expect((await run()).state.error).toContain('already installing an update');
		expect(calls).toEqual([]);
	});

	test('fails when the release can not be found or was not installed', async () => {
		printer.available = '?';
		expect((await run()).state.error).toContain('internet connection');
		printer.available = '3.1.0';
		printer.installsReleases = false;
		expect((await run()).state.error).toContain('RatOS 3.1.0 was not installed, 3.0.0 is');
	});

	test('keeps a newer Kalico and stops at a diverged one', async () => {
		git(kalico.directory, 'commit', '-q', '--allow-empty', '-m', 'newer');
		expect((await run()).steps.kalico.status).toBe('skipped');
		git(kalico.directory, 'reset', '-q', '--hard', kalico.old);
		git(kalico.directory, 'commit', '-q', '--allow-empty', '-m', 'other');
		const { result, state } = await run();
		expect(result).toBe('failed');
		expect(state.error).toContain('ratos doctor');
	});

	test('reports boards that failed to flash', async () => {
		printer.boards = [board('outdated')];
		printer.flashResults = [{ board: { name: 'Octopus', manufacturer: 'BTT' }, result: 'error', message: 'no DFU' }];
		const { result, steps } = await run();
		expect(result).toBe('failed');
		expect(steps.firmware).toMatchObject({ status: 'failed', message: 'BTT Octopus was not flashed: no DFU' });
		expect(steps.verify.status).toBe('pending');
	});

	test('leaves boards that need manual flashing to the user', async () => {
		printer.boards = [board('outdated', false)];
		const { result, steps } = await run();
		expect(result).toBe('succeeded');
		expect(calls.some((c) => c.includes('flash'))).toBe(false);
		expect(steps.verify.status).toBe('warning');
		expect(steps.verify.message).toContain('BTT Octopus has to be flashed manually');
	});

	test('does not flash a printer that has not been set up', async () => {
		rmSync(path.join(dataDir(), 'last-printer-settings.json'));
		printer.boards = null;
		printer.klippyState = 'error';
		const { result, steps } = await run();
		expect(result).toBe('succeeded');
		expect(steps.firmware.status).toBe('skipped');
	});

	test('warns when Klipper does not start', async () => {
		printer.klippyState = 'error';
		expect((await run()).steps.verify).toMatchObject({
			status: 'warning',
			message: expect.stringContaining('Klipper did not start'),
		});
	});

	test('starts over after an interrupted run or an unreadable file', async () => {
		const file = path.join(dataDir(), 'updater-state.json');
		const { state } = await run();
		const interrupted = { ...state, status: 'running' as const, updatedAt: Date.now() - 10 * 60 * 1000 };
		expect(isInterrupted(interrupted)).toBe(true);
		expect(isInterrupted({ ...interrupted, updatedAt: Date.now() })).toBe(false);
		writeFileSync(file, JSON.stringify(interrupted));
		expect((await run()).state.runId).not.toBe(state.runId);
		writeFileSync(file, '{');
		expect((await run()).result).toBe('succeeded');
		expect(JSON.parse(readFileSync(file, 'utf-8')).status).toBe('succeeded');
	});
});
