import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getConfiguratorStatus, getRepoStatus, parsePinnedCommit } from '@/server/helpers/component-status';
import {
	findBoardBySerial,
	getBoardStatuses,
	getFirmwareCommit,
	type SystemStatus,
} from '@/server/helpers/system-status';
import { getAttentionItems } from '@/helpers/system-status';
import { withFirmwareLock } from '@/server/helpers/firmware-lock';
import type { Board } from '@/zods/boards';

describe('parsePinnedCommit', () => {
	const conf =
		'[update_manager klipper]\nchannel: dev\npinned_commit: ABCDEF12\n\n[update_manager moonraker]\nchannel: dev\n';
	test('reads the pin of the requested section only', () => {
		expect(parsePinnedCommit(conf, 'klipper')).toBe('abcdef12');
		expect(parsePinnedCommit(conf, 'moonraker')).toBeNull();
		expect(parsePinnedCommit(conf, 'missing')).toBeNull();
	});
});

describe('getRepoStatus', () => {
	let repo: string;
	const git = (...args: string[]) =>
		execFileSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args])
			.toString()
			.trim();
	const commit = (message: string) => {
		git('commit', '-q', '--allow-empty', '-m', message);
		return git('rev-parse', 'HEAD');
	};
	beforeEach(async () => {
		repo = await mkdtemp(path.join(os.tmpdir(), 'ratos-system-status-'));
		git('init', '-q', '-b', 'main');
	});
	afterEach(() => rm(repo, { recursive: true, force: true }));

	test('compares the checked out commit with the pin', async () => {
		const first = commit('first');
		const second = commit('second');
		expect((await getRepoStatus(repo, second)).state).toBe('current');
		expect((await getRepoStatus(repo, first)).state).toBe('ahead');
		git('reset', '-q', '--hard', first);
		expect((await getRepoStatus(repo, second)).state).toBe('outdated');
		commit('other');
		expect((await getRepoStatus(repo, second)).state).toBe('diverged');
	});

	test('is unknown when the pin is not fetched, missing, or there is no repository', async () => {
		commit('first');
		expect((await getRepoStatus(repo, 'f'.repeat(40))).state).toBe('unknown');
		expect((await getRepoStatus(repo, null)).state).toBe('unknown');
		expect((await getRepoStatus(path.join(repo, 'missing'), 'abcdef12')).state).toBe('unknown');
	});
});

test.each([
	['3.0.0-alpha.2', '3.0.0-alpha.2', 'current'],
	['3.0.0-alpha.2', '3.0.0-alpha.10', 'outdated'],
	['3.0.0-alpha.2', '3.0.0', 'outdated'],
	['3.1.0', '3.0.0', 'ahead'],
	['3.0.0', '?', 'unknown'],
	['3.0.0', 'RatOS 3.0.1', 'unknown'],
	[null, '3.0.0', 'unknown'],
])('configurator %s with %s available is %s', (installed, available, state) => {
	expect(getConfiguratorStatus(installed, available).state).toBe(state);
});

test.each([
	['v2026.11.00-4-g201470df', '201470df'],
	['v2026.11.00-4-g201470df-dirty-20261207_101010-ratos', '201470df'],
	['201470df', '201470df'],
	['201470df-20261207_101010-ratos', '201470df'],
	['?', null],
	['v0.12.0', null],
])('firmware version %s was built from %s', (version, commit) => {
	expect(getFirmwareCommit(version)).toBe(commit);
});

const board = (id: string, extra = {}) =>
	({ id, name: id, manufacturer: 'BTT', flashScript: 'flash.sh', compileScript: 'compile.sh', ...extra }) as Board;

describe('boards', () => {
	const boards = [
		board('btt-octopus-11'),
		board('btt-octopus-11-407'),
		board('btt-ebb42-12', { disableAutoFlash: true }),
		board('rpi', { serialPath: '/tmp/klipper_host_mcu' }),
	];

	test('finds the most specific board', () => {
		expect(findBoardBySerial(boards, '/dev/RatOS/btt-octopus-11')?.id).toBe('btt-octopus-11');
		expect(findBoardBySerial(boards, '/dev/RatOS/btt-octopus-11-407')?.id).toBe('btt-octopus-11-407');
		expect(findBoardBySerial(boards, '/dev/RatOS/btt-ebb42-12-t0')?.id).toBe('btt-ebb42-12');
		expect(findBoardBySerial(boards, '/tmp/klipper_host_mcu')?.id).toBe('rpi');
		expect(findBoardBySerial(boards, '/dev/ttyACM0')).toBeNull();
		expect(findBoardBySerial(boards, undefined)).toBeNull();
	});

	test('compares firmware with the installed Kalico commit', () => {
		const result = getBoardStatuses(
			{
				mcu: { mcu_version: 'v1-4-g201470df' },
				'mcu toolboard_t0': { mcu_version: 'v1-3-gaaaaaaaa' },
				'mcu offline': {},
				configfile: {
					settings: {
						mcu: { serial: '/dev/RatOS/btt-octopus-11' },
						'mcu toolboard_t0': { serial: '/dev/RatOS/btt-ebb42-12-t0' },
						'mcu offline': { canbus_uuid: '123' },
					},
				},
			},
			'201470dfbdf1c8227b510828a8165335966757a4',
			boards,
		);
		expect(result.map((b) => [b.section, b.boardName, b.state, b.canAutoFlash])).toEqual([
			['mcu', 'BTT btt-octopus-11', 'current', true],
			['mcu toolboard_t0', 'BTT btt-ebb42-12', 'outdated', false],
			['mcu offline', null, 'unknown', false],
		]);
	});
});

test('attention items only list what the user should act on', () => {
	const ok = { state: 'current', installed: '1', expected: '1' } as const;
	const status: SystemStatus = { configurator: ok, kalico: ok, moonraker: ok, boards: [], boardsError: null };
	expect(getAttentionItems(status)).toEqual([]);
	expect(getAttentionItems({ ...status, moonraker: { ...ok, state: 'ahead' }, boards: null })).toEqual([]);
	expect(getAttentionItems({ ...status, configurator: { ...ok, state: 'outdated', expected: '2.0.0' } })).toEqual([
		'RatOS 2.0.0 is available.',
	]);
});

describe('withFirmwareLock', () => {
	const respondWith = (state: string) =>
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => Response.json({ result: { eventtime: 1, status: { print_stats: { state } } } })),
		);
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	test('rejects a second run, and releases the lock after success and failure', async () => {
		let finish = () => {};
		const first = withFirmwareLock({ requireIdlePrinter: false }, () => new Promise<void>((r) => (finish = r)));
		await expect(withFirmwareLock({ requireIdlePrinter: false }, async () => 1)).rejects.toMatchObject({
			code: 'CONFLICT',
		});
		finish();
		await first;
		await expect(
			withFirmwareLock({ requireIdlePrinter: false }, async () => {
				throw new Error('boom');
			}),
		).rejects.toThrow('boom');
		expect(await withFirmwareLock({ requireIdlePrinter: false }, async () => 1)).toBe(1);
	});

	test.each(['printing', 'paused'])('refuses to flash while %s, then releases the lock', async (state) => {
		respondWith(state);
		const flash = vi.fn(async () => 1);
		await expect(withFirmwareLock({ requireIdlePrinter: true }, flash)).rejects.toMatchObject({
			code: 'PRECONDITION_FAILED',
		});
		expect(flash).not.toHaveBeenCalled();
		respondWith('standby');
		expect(await withFirmwareLock({ requireIdlePrinter: true }, flash)).toBe(1);
	});

	test('refuses to flash when Moonraker is unreachable', async () => {
		vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
		await expect(withFirmwareLock({ requireIdlePrinter: true }, async () => 1)).rejects.toMatchObject({
			code: 'PRECONDITION_FAILED',
		});
	});
});
