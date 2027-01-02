import { serverSchema } from '@/env/schema.mjs';
import { Progress } from '@/cli/updater/progress';
import { runUpdater } from '@/cli/updater/run';

/** ratos-updater.service starts the updater again after this exit code, from the release that was just installed. */
const EXIT_HANDOFF = 75;

const log = (message: string) => {
	// eslint-disable-next-line no-console
	console.log(`${new Date().toISOString()} ${message}`);
};

// The service sets these from ~/printer_data/systemd/ratos-configurator.env.
const environment = serverSchema
	.pick({
		KLIPPER_CONFIG_PATH: true,
		KLIPPER_DIR: true,
		MOONRAKER_DIR: true,
		RATOS_CONFIGURATION_PATH: true,
		RATOS_DATA_DIR: true,
		RATOS_SCRIPT_DIR: true,
	})
	.parse(process.env);

const progress = await Progress.open(environment.RATOS_DATA_DIR, log);
log(progress.resumed ? 'Continuing the update with the new release' : 'Starting the update');

process.on('SIGTERM', () => {
	progress.fail('The updater was stopped before it finished.');
	process.exit(1);
});

const result = await runUpdater(
	{
		environment,
		moonrakerUrl: process.env.RATOS_MOONRAKER_URL ?? 'http://127.0.0.1:7125',
		configuratorUrl: process.env.RATOS_CONFIGURATOR_URL ?? 'http://127.0.0.1:3000/ratos',
		pollMs: 2000,
		waitMs: 3 * 60 * 1000,
	},
	progress,
);
log(`Update ${result}`);
process.exit({ succeeded: 0, failed: 1, handoff: EXIT_HANDOFF }[result]);
