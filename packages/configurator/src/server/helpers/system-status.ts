import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Board } from '@/zods/boards';
import { getReleaseVersion } from '@/server/helpers/version';
import {
	getConfiguratorStatus,
	getRepoStatus,
	git,
	parsePinnedCommit,
	type ComponentStatus,
} from '@/server/helpers/component-status';
import { getLogger } from '@/server/helpers/logger';
import { getErrorMessage } from '@/utils/exception-handling';

const MOONRAKER_URL = 'http://127.0.0.1:7125';
const REQUEST_TIMEOUT_MS = 5000;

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
	const warn = (message: string) => getLogger().warn(message);
	const [installedVersion, availableVersion, kalico, moonraker, kalicoCommit, objects] = await Promise.all([
		getReleaseVersion().catch(logFailure('the installed RatOS version')),
		getAvailableConfiguratorVersion().catch(logFailure('the available RatOS version')),
		getRepoStatus(environment.KLIPPER_DIR, parsePinnedCommit(moonrakerConf, 'klipper'), warn),
		getRepoStatus(environment.MOONRAKER_DIR, parsePinnedCommit(moonrakerConf, 'moonraker'), warn),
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
