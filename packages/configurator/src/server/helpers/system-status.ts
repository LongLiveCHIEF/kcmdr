import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import semver from 'semver';
import { z } from 'zod';
import type { Board } from '@/zods/boards';
import { getReleaseVersion } from '@/server/helpers/version';
import { getLogger } from '@/server/helpers/logger';
import { getErrorMessage } from '@/utils/exception-handling';

const MOONRAKER_URL = 'http://127.0.0.1:7125';
const REQUEST_TIMEOUT_MS = 5000;

/**
 * - `current`: matches this RatOS release
 * - `outdated`: Moonraker's update manager can update it
 * - `ahead`: newer than the pinned commit
 * - `diverged`: on a different history than the pinned commit, so Moonraker won't update it
 * - `unknown`: could not be compared
 */
export type ComponentState = 'current' | 'outdated' | 'ahead' | 'diverged' | 'unknown';

export interface ComponentStatus {
	state: ComponentState;
	installed: string | null;
	expected: string | null;
}

export interface BoardFirmwareStatus {
	/** The Klipper config section, for example `mcu` or `mcu toolboard_t0`. */
	section: string;
	boardName: string | null;
	firmwareVersion: string | null;
	state: 'current' | 'outdated' | 'unknown';
	/** Whether "Flash Connected Boards" includes this board. */
	canAutoFlash: boolean;
}

export interface SystemStatus {
	configurator: ComponentStatus;
	kalico: ComponentStatus;
	moonraker: ComponentStatus;
	/** null when Klipper can't report its boards, see boardsError. */
	boards: BoardFirmwareStatus[] | null;
	boardsError: string | null;
}

const git = async (repo: string, ...args: string[]) =>
	(await promisify(execFile)('git', ['-C', repo, ...args], { timeout: REQUEST_TIMEOUT_MS })).stdout.trim();

/** Reads `pinned_commit` from an `[update_manager <name>]` section of a moonraker.conf. */
export const parsePinnedCommit = (moonrakerConf: string, name: string): string | null => {
	let inSection = false;
	for (const line of moonrakerConf.split('\n')) {
		const section = line.match(/^\[(.+?)\]/);
		if (section) {
			inSection = section[1].trim() === `update_manager ${name}`;
			continue;
		}
		const pin = inSection ? line.match(/^pinned_commit\s*[:=]\s*([0-9a-f]+)/i) : null;
		if (pin) {
			return pin[1].toLowerCase();
		}
	}
	return null;
};

/** Compares a repository's checked out commit with its pinned commit, the way Moonraker does. */
export const getRepoStatus = async (repo: string, pin: string | null): Promise<ComponentStatus> => {
	let head: string;
	let installed: string;
	try {
		head = await git(repo, 'rev-parse', 'HEAD');
		installed = await git(repo, 'describe', '--tags', '--always', '--abbrev=8');
	} catch (e) {
		getLogger().warn(`Could not read the installed version of ${repo}: ${getErrorMessage(e)}`);
		return { state: 'unknown', installed: null, expected: pin?.slice(0, 8) ?? null };
	}
	if (pin == null) {
		return { state: 'unknown', installed, expected: null };
	}
	if (head.startsWith(pin)) {
		return { state: 'current', installed, expected: installed };
	}
	let expected = pin.slice(0, 8);
	try {
		expected = await git(repo, 'describe', '--tags', '--always', '--abbrev=8', pin);
	} catch (e) {
		// The pinned commit isn't fetched until Moonraker's next refresh, so its history isn't known yet.
		return { state: 'unknown', installed, expected };
	}
	const isAncestor = (ancestor: string, descendant: string) =>
		git(repo, 'merge-base', '--is-ancestor', ancestor, descendant).then(
			() => true,
			() => false,
		);
	if (await isAncestor(head, pin)) {
		return { state: 'outdated', installed, expected };
	}
	return { state: (await isAncestor(pin, head)) ? 'ahead' : 'diverged', installed, expected };
};

export const getConfiguratorStatus = (installed: string | null, available: string | null): ComponentStatus => {
	const status = { installed, expected: available };
	if (!semver.valid(installed, { loose: true }) || !semver.valid(available, { loose: true })) {
		return { ...status, state: 'unknown' };
	}
	const order = semver.compare(installed!, available!, { loose: true });
	return { ...status, state: order === 0 ? 'current' : order < 0 ? 'outdated' : 'ahead' };
};

/**
 * The commit in a firmware version, for example `201470df` in `v2026.11.00-4-g201470df`.
 * Local builds append `-dirty` and/or `-<date>-<hostname>`, and repositories without tags report only the commit.
 */
export const getFirmwareCommit = (version: string): string | null =>
	(version.match(/-g([0-9a-f]{7,40})(?=-|$)/) ?? version.match(/^([0-9a-f]{7,40})(?=-|$)/))?.[1] ?? null;

/** Finds the board behind a config section's `serial`, for example `/dev/RatOS/btt-ebb42-12-t0`. */
export const findBoardBySerial = <T extends Pick<Board, 'id' | 'serialPath'>>(
	boards: T[],
	serial: string | undefined,
): T | null => {
	if (serial == null) {
		return null;
	}
	const device = path.basename(serial);
	return (
		boards
			.filter((b) => b.serialPath === serial || device === b.id || device.startsWith(`${b.id}-`))
			// btt-octopus-11-407 also starts with btt-octopus-11
			.sort((a, b) => b.id.length - a.id.length)[0] ?? null
	);
};

const McuObject = z.object({ mcu_version: z.string().optional() }).passthrough();
const ConfigFileObject = z.object({ settings: z.record(z.object({ serial: z.string().optional() }).passthrough()) });

export const getBoardStatuses = (
	objects: Record<string, unknown>,
	kalicoCommit: string | null,
	boards: Board[],
): BoardFirmwareStatus[] => {
	const config = ConfigFileObject.safeParse(objects.configfile);
	return Object.keys(objects)
		.filter((name) => name === 'mcu' || name.startsWith('mcu '))
		.map((section) => {
			const mcu = McuObject.safeParse(objects[section]);
			const firmwareVersion = (mcu.success && mcu.data.mcu_version) || null;
			const commit = firmwareVersion ? getFirmwareCommit(firmwareVersion) : null;
			const board = findBoardBySerial(boards, config.success ? config.data.settings[section]?.serial : undefined);
			return {
				section,
				boardName: board ? `${board.manufacturer} ${board.name}` : null,
				firmwareVersion,
				state:
					commit == null || kalicoCommit == null ? 'unknown' : kalicoCommit.startsWith(commit) ? 'current' : 'outdated',
				canAutoFlash:
					board != null && board.flashScript != null && board.compileScript != null && board.disableAutoFlash !== true,
			};
		});
};

const queryMoonraker = async <T extends z.ZodTypeAny>(endpoint: string, schema: T): Promise<z.output<T>> => {
	const response = await fetch(`${MOONRAKER_URL}${endpoint}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
	if (!response.ok) {
		throw new Error(`Moonraker answered ${endpoint} with HTTP ${response.status}`);
	}
	return z.object({ result: schema }).parse(await response.json()).result;
};

const queryBoardObjects = async () => {
	const { objects } = await queryMoonraker('/printer/objects/list', z.object({ objects: z.array(z.string()) }));
	const query = objects
		.filter((name) => name === 'mcu' || name.startsWith('mcu '))
		.map((name) => `${encodeURIComponent(name)}=mcu_version`)
		.concat('configfile=settings')
		.join('&');
	return (await queryMoonraker(`/printer/objects/query?${query}`, z.object({ status: z.record(z.unknown()) }))).status;
};

const getAvailableConfiguratorVersion = async () => {
	const status = await queryMoonraker(
		'/machine/update/status',
		z.object({ version_info: z.record(z.object({ remote_version: z.string().optional() }).passthrough()) }),
	);
	return status.version_info['ratos-configurator']?.remote_version ?? null;
};

/** Compares what is installed with what this RatOS release expects. Changes nothing. */
export const getSystemStatus = async (
	environment: { KLIPPER_DIR: string; MOONRAKER_DIR: string; RATOS_CONFIGURATION_PATH: string },
	boards: Board[],
): Promise<SystemStatus> => {
	const logFailure = (what: string) => (e: unknown) => {
		getLogger().warn(`Could not read ${what}: ${getErrorMessage(e)}`);
		return null;
	};
	const moonrakerConf = await readFile(path.join(environment.RATOS_CONFIGURATION_PATH, 'moonraker.conf'), 'utf-8');
	const [installedVersion, availableVersion, kalico, moonraker, kalicoCommit, objects] = await Promise.all([
		getReleaseVersion().catch(logFailure('the installed RatOS version')),
		getAvailableConfiguratorVersion().catch(logFailure('the available RatOS version')),
		getRepoStatus(environment.KLIPPER_DIR, parsePinnedCommit(moonrakerConf, 'klipper')),
		getRepoStatus(environment.MOONRAKER_DIR, parsePinnedCommit(moonrakerConf, 'moonraker')),
		git(environment.KLIPPER_DIR, 'rev-parse', 'HEAD').catch(logFailure('the installed Kalico commit')),
		queryBoardObjects().catch(logFailure('the board firmware versions')),
	]);
	return {
		configurator: getConfiguratorStatus(installedVersion, availableVersion),
		kalico,
		moonraker,
		boards: objects ? getBoardStatuses(objects, kalicoCommit, boards) : null,
		boardsError: objects ? null : 'Klipper is not connected, so the firmware versions could not be read.',
	};
};
