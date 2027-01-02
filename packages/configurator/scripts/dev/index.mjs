// Starts `next dev` against a stand-in printer. Run it through nx:
//
//   pnpm nx run ratos-configurator:dev         a configured printer with boards and pending updates
//   pnpm nx run ratos-configurator:dev:blank   a printer that has not been set up yet
//
// Everything the printer stores lives in a temporary folder that is removed on exit.

import { spawn } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { createPrinter, MOCK_PASSWORD, PACKAGE_DIR } from './printer.mjs';
import { MOONRAKER_HOST, startMoonraker } from './moonraker.mjs';

const args = process.argv.slice(2);
const blank = args.includes('--blank');
const nextArgs = args.filter((arg) => arg !== '--blank');
const portFlag = nextArgs.findIndex((arg) => arg === '-p' || arg === '--port');
const port = portFlag === -1 ? '3000' : nextArgs[portFlag + 1];

const printer = createPrinter({ blank });
const children = [];
let stopping = false;
const stop = (code) => {
	if (stopping) {
		return;
	}
	stopping = true;
	children.forEach((child) => child.kill('SIGTERM'));
	// next dev may still write a file while it shuts down.
	setTimeout(() => {
		rmSync(printer.root, { recursive: true, force: true });
		process.exit(code);
	}, 500);
};
['SIGINT', 'SIGTERM', 'SIGHUP'].forEach((signal) => process.on(signal, () => stop(0)));

const env = {
	...process.env,
	...printer.env,
	PORT: port,
	// The configurator and the updater let this file override .env and .env.local.
	RATOS_ENV_FILE: printer.envFile,
	RATOS_UPDATER_SERVICE_FILE: printer.envFile,
	// Network and login settings change this stand-in, not the developer's computer.
	RATOS_DEV_HOST_DIR: printer.hostDir,
	PATH: `${path.join(PACKAGE_DIR, 'scripts/dev/host')}${path.delimiter}${process.env.PATH}`,
	NEXT_PUBLIC_KLIPPER_HOSTNAME: MOONRAKER_HOST,
};

try {
	await startMoonraker({ printer, env, configuratorUrl: `http://127.0.0.1:${port}/ratos` });
} catch (e) {
	console.error(
		e.code === 'EADDRINUSE'
			? `${MOONRAKER_HOST} is already in use, so the stand-in Moonraker can't start. Stop the other Moonraker or dev server, or use the "printer" configuration.`
			: e,
	);
	rmSync(printer.root, { recursive: true, force: true });
	process.exit(1);
}

const bin = (name, file) => path.join(PACKAGE_DIR, 'node_modules', name, file);
const binOf = (name) => {
	const { bin: entry } = JSON.parse(readFileSync(bin(name, 'package.json'), 'utf-8'));
	return bin(name, typeof entry === 'string' ? entry : entry[name]);
};
const next = spawn(process.execPath, [binOf('next'), 'dev', ...nextArgs], {
	cwd: PACKAGE_DIR,
	env,
	stdio: ['ignore', 'pipe', 'inherit'],
});
const pretty = spawn(process.execPath, [binOf('pino-pretty'), '-c'], {
	cwd: PACKAGE_DIR,
	stdio: [next.stdout, 'inherit', 'inherit'],
});
children.push(next, pretty);
next.on('exit', (code) => stop(code ?? 0));
console.log(
	`${blank ? 'Blank' : 'Mock'} printer: http://127.0.0.1:${port}/ratos (host password: ${MOCK_PASSWORD}, data in ${printer.root})`,
);
