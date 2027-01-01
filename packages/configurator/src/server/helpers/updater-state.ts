import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { UpdaterState } from '@/zods/updater';

// The updater bundles this module and runs outside the configurator, so don't use the server's logger here.

/** The development server points this at a file that exists, because it has no systemd service. */
const getServiceFile = () => process.env.RATOS_UPDATER_SERVICE_FILE ?? '/etc/systemd/system/ratos-updater.service';
const INTERRUPTED_AFTER_MS = 60 * 1000;

export const getUpdaterStatePath = (dataDir: string) => path.join(dataDir, 'updater-state.json');

/** The last or current run, or null when there is none or it can't be read. */
export const readUpdaterState = async (dataDir: string): Promise<UpdaterState | null> => {
	try {
		return UpdaterState.parse(JSON.parse(await readFile(getUpdaterStatePath(dataDir), 'utf-8')));
	} catch (e) {
		return null;
	}
};

/** A run that stopped reporting, for example because the printer lost power. */
export const isInterrupted = (state: UpdaterState, now = Date.now()) =>
	state.status === 'running' && Math.abs(now - state.updatedAt) > INTERRUPTED_AFTER_MS;

export const getUpdaterStatus = async (dataDir: string) => {
	const state = await readUpdaterState(dataDir);
	return {
		/** False on printers set up before the updater existed, until `ratos doctor` installs it. */
		installed: existsSync(getServiceFile()),
		state,
		interrupted: state != null && isInterrupted(state),
	};
};
