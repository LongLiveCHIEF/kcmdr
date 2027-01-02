import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CONFIGURATION_DIR = path.join(PACKAGE_DIR, 'configuration');

export const MOCK_PASSWORD = 'raspberry';
export const LATEST_RELEASE = '3.0.0';
const OUTDATED_RELEASE = '3.0.0-beta.1';

/** The settings the wizard would save for a V-Core 4 300 with its default hardware. */
export const getMockPrinterSettings = () => {
	const { defaults } = JSON.parse(
		readFileSync(path.join(CONFIGURATION_DIR, 'printers/v-core-4/printer-definition.json'), 'utf-8'),
	);
	return {
		printer: 'v-core-4',
		size: 300,
		controlboard: defaults.board,
		controllerFan: '2pin',
		toolheads: defaults.toolheads.map((toolhead) => ({ thermistor: 'PT1000', ...toolhead })),
		rails: defaults.rails,
	};
};

export const git = (repo, ...args) =>
	execFileSync('git', ['-C', repo, '-c', 'user.name=dev', '-c', 'user.email=dev@localhost', ...args], {
		encoding: 'utf-8',
	}).trim();

/** A small repository with the history System Status compares. Returns its newest commit. */
const createRepo = (repo, { tag, outdated }) => {
	mkdirSync(repo, { recursive: true });
	git(repo, 'init', '--quiet');
	const commit = (message) =>
		git(repo, '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--no-verify', '--allow-empty', '-m', message);
	commit(tag);
	git(repo, '-c', 'tag.gpgsign=false', 'tag', tag);
	['one', 'two', 'three'].forEach(commit);
	const latest = git(repo, 'rev-parse', 'HEAD');
	if (outdated) {
		git(repo, 'reset', '--quiet', '--hard', 'HEAD~2');
	}
	return latest;
};

/** Lays out the home directory of a printer in a temporary folder. */
export const createPrinter = ({ blank }) => {
	const root = mkdtempSync(path.join(tmpdir(), 'ratos-dev-'));
	const at = (...parts) => path.join(root, ...parts);
	const install = at('ratos-configurator/packages/configurator');
	['printer_data/config', 'printer_data/logs', 'printer_data/ratos', 'klippy-env'].forEach((dir) =>
		mkdirSync(at(dir), { recursive: true }),
	);

	const klipper = at('klipper');
	const moonraker = at('moonraker');
	const pins = {
		klipper: createRepo(klipper, { tag: 'v2026.11.00', outdated: !blank }),
		moonraker: createRepo(moonraker, { tag: 'v0.11.0', outdated: !blank }),
	};
	// The configurator links its extensions in here.
	mkdirSync(path.join(klipper, 'klippy/extras'), { recursive: true });
	mkdirSync(path.join(moonraker, 'moonraker/components'), { recursive: true });

	// The repository's own configuration, except for the versions it pins.
	const configuration = path.join(install, 'configuration');
	mkdirSync(configuration, { recursive: true });
	for (const entry of readdirSync(CONFIGURATION_DIR).filter((name) => name !== 'moonraker.conf')) {
		symlinkSync(path.join(CONFIGURATION_DIR, entry), path.join(configuration, entry));
	}
	const sections = readFileSync(path.join(CONFIGURATION_DIR, 'moonraker.conf'), 'utf-8').split(/^(?=\[)/m);
	const pinned = sections.map((section) => {
		const pin = pins[section.match(/^\[update_manager (\w+)\]/)?.[1]];
		return pin ? section.replace(/^(pinned_commit\s*[:=]\s*).*$/m, `$1${pin}`) : section;
	});
	writeFileSync(path.join(configuration, 'moonraker.conf'), pinned.join(''));
	symlinkSync(configuration, at('printer_data/config/RatOS'));

	mkdirSync(path.join(install, 'src'));
	symlinkSync(path.join(PACKAGE_DIR, 'src/scripts'), path.join(install, 'src/scripts'));
	const releaseInfo = at('ratos-configurator/release_info.json');
	writeFileSync(releaseInfo, JSON.stringify({ version: blank ? LATEST_RELEASE : OUTDATED_RELEASE }));
	if (!blank) {
		writeFileSync(at('printer_data/ratos/last-printer-settings.json'), JSON.stringify(getMockPrinterSettings()));
	}

	// Read and changed by the commands in scripts/dev/host.
	mkdirSync(at('host'));
	Object.entries({ hostname: 'ratos', password: MOCK_PASSWORD, wifi: 'Workshop' }).forEach(([name, value]) =>
		writeFileSync(at('host', name), value),
	);

	const env = {
		USER: userInfo().username,
		NODE_ENV: 'development',
		RATOS_CONFIGURATION_PATH: at('printer_data/config/RatOS'),
		KLIPPER_CONFIG_PATH: at('printer_data/config'),
		RATOS_SCRIPT_DIR: path.join(install, 'src/scripts'),
		KLIPPER_DIR: klipper,
		KLIPPER_ENV: at('klippy-env'),
		MOONRAKER_DIR: moonraker,
		LOG_FILE: at('printer_data/logs/ratos-configurator.log'),
		RATOS_DATA_DIR: at('printer_data/ratos'),
	};
	const envFile = at('ratos-configurator.env');
	writeFileSync(
		envFile,
		Object.entries(env)
			.map(([key, value]) => `${key}=${value}\n`)
			.join(''),
	);
	return {
		root,
		hostDir: at('host'),
		databaseBackups: at('printer_data/backup/database'),
		env,
		envFile,
		blank,
		klipper,
		moonraker,
		pins,
		releaseInfo,
	};
};
