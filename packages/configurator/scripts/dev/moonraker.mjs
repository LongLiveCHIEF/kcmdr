import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { git, LATEST_RELEASE, PACKAGE_DIR } from './printer.mjs';

// The configurator's server always talks to Moonraker on this address.
const HOST = '127.0.0.1';
const PORT = 7125;
export const MOONRAKER_HOST = `${HOST}:${PORT}`;

const UPDATER = path.resolve(PACKAGE_DIR, '../cli/dist/updater.mjs');
const EXIT_HANDOFF = 75;
/** Starts every SQLite file, which the configurator checks. The rest of the mock's database is JSON. */
const SQLITE_HEADER = 'SQLite format 3\0';

/** Just enough of Moonraker's API for the configurator and the updater. Nothing is flashed. */
export const startMoonraker = async ({ printer, env, configuratorUrl }) => {
	let database = {};
	const describe = () => git(printer.klipper, 'describe', '--tags', '--always', '--abbrev=8');
	let firmware = describe();
	let updaterRunning = false;

	const startUpdater = () => {
		if (updaterRunning) {
			return;
		}
		updaterRunning = true;
		const run = () =>
			spawn(process.execPath, [UPDATER], {
				cwd: '/',
				stdio: 'inherit',
				env: { ...env, RATOS_CONFIGURATOR_URL: `http://${MOONRAKER_HOST}/configurator` },
			}).on('exit', (code) => {
				if (code === EXIT_HANDOFF) {
					setTimeout(run, 1000);
				} else {
					updaterRunning = false;
				}
			});
		run();
	};

	const getObjects = () => ({
		webhooks: { state: 'ready' },
		print_stats: { state: 'standby' },
		...(printer.blank
			? { configfile: { settings: {} } }
			: {
					mcu: { mcu_version: firmware },
					'mcu toolboard_t0': { mcu_version: firmware },
					configfile: {
						settings: {
							mcu: { serial: '/dev/RatOS/btt-octopus-11' },
							'mcu toolboard_t0': { serial: '/dev/RatOS/btt-ebb42-12-t0' },
						},
					},
				}),
	});
	const getUpdateStatus = () => ({
		busy: false,
		version_info: {
			'ratos-configurator': { remote_version: LATEST_RELEASE },
			klipper: { remote_hash: printer.pins.klipper },
			moonraker: { remote_hash: printer.pins.moonraker },
		},
	});

	/** Answers a request, or returns null for anything that isn't there. */
	const call = async (method, params = {}) => {
		switch (method) {
			case 'server/info':
				return { klippy_connected: true, klippy_state: 'ready', components: [], failed_components: [] };
			case 'printer/info':
				return { state: 'ready', state_message: 'Printer is ready', hostname: 'ratos-dev' };
			case 'printer/objects/list':
				return { objects: Object.keys(getObjects()) };
			case 'printer/objects/query':
			case 'printer/objects/subscribe':
				return { eventtime: 1, status: getObjects() };
			case 'server/database/post_item':
				(database[params.namespace] ??= {})[params.key] = params.value;
				return { ...params };
			case 'server/database/item':
			case 'server/database/get_item': {
				const values = database[params.namespace];
				const value = params.key == null ? values : values?.[params.key];
				return value === undefined ? null : { namespace: params.namespace, key: params.key, value };
			}
			case 'server/database/backup': {
				const file = path.join(printer.databaseBackups, path.basename(params.filename));
				mkdirSync(printer.databaseBackups, { recursive: true });
				writeFileSync(file, `${SQLITE_HEADER}${JSON.stringify(database)}`);
				return { backup_path: file };
			}
			case 'server/database/restore': {
				const file = path.join(printer.databaseBackups, path.basename(params.filename));
				database = JSON.parse(readFileSync(file, 'utf-8').slice(SQLITE_HEADER.length));
				return { restored_tables: [], restored_namespaces: Object.keys(database) };
			}
			case 'machine/update/status':
			case 'machine/update/refresh':
				return getUpdateStatus();
			case 'machine/update/client':
				await wait(5000);
				writeFileSync(printer.releaseInfo, JSON.stringify({ version: LATEST_RELEASE }));
				return 'ok';
			case 'machine/update/klipper':
			case 'machine/update/moonraker': {
				await wait(4000);
				const name = method.split('/')[2];
				git(printer[name], 'reset', '--quiet', '--hard', printer.pins[name]);
				return 'ok';
			}
			case 'machine/services/start':
				if (params.service === 'ratos-updater') {
					startUpdater();
				}
				return 'ok';
			case 'machine/services/stop':
			case 'machine/services/restart':
			case 'printer/restart':
				return 'ok';
			default:
				return null;
		}
	};

	/** The updater reaches the configurator through here, so that flashing can be simulated. */
	const proxyToConfigurator = async (url) => {
		if (url.pathname.endsWith('mcu.flashAllConnected')) {
			await wait(5000);
			firmware = describe();
			const boards = printer.blank
				? []
				: [
						{ manufacturer: 'BIGTREETECH', name: 'Octopus V1.1 F446' },
						{ manufacturer: 'BIGTREETECH', name: 'EBB42 V1.2' },
					];
			const flashResults = boards.map((board) => ({ board, result: 'success', message: '' }));
			return { status: 200, body: JSON.stringify({ result: { data: { flashResults } } }) };
		}
		const answer = await fetch(`${configuratorUrl}${url.pathname.slice('/configurator'.length)}${url.search}`);
		return { status: answer.status, body: await answer.text() };
	};

	const server = http.createServer(async (request, response) => {
		response.setHeader('Access-Control-Allow-Origin', '*');
		response.setHeader('Access-Control-Allow-Headers', '*');
		response.setHeader('Access-Control-Allow-Methods', '*');
		response.setHeader('Content-Type', 'application/json');
		if (request.method === 'OPTIONS') {
			response.end();
			return;
		}
		try {
			const url = new URL(request.url, `http://${MOONRAKER_HOST}`);
			if (url.pathname.startsWith('/configurator/')) {
				const { status, body } = await proxyToConfigurator(url);
				response.writeHead(status).end(body);
				return;
			}
			let body = '';
			for await (const chunk of request) {
				body += chunk;
			}
			let method = url.pathname.slice(1);
			if (method === 'server/database/item' && request.method === 'POST') {
				method = 'server/database/post_item';
			}
			const params = { ...Object.fromEntries(url.searchParams), ...(body ? JSON.parse(body) : {}) };
			const result = await call(method, params);
			response
				.writeHead(result == null ? 404 : 200)
				.end(JSON.stringify(result == null ? { error: { code: 404, message: 'Not Found' } } : { result }));
		} catch (e) {
			response.writeHead(500).end(JSON.stringify({ error: { code: 500, message: String(e) } }));
		}
	});
	await new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(PORT, HOST, resolve);
	});

	new WebSocketServer({ server }).on('connection', (socket) =>
		socket.on('message', async (data) => {
			const { id, method, params } = JSON.parse(data);
			const result = await call(method.replaceAll('.', '/'), params).catch(() => null);
			const answer = result == null ? { error: { code: 404, message: 'Not Found' } } : { result };
			socket.send(JSON.stringify({ jsonrpc: '2.0', id, ...answer }));
		}),
	);
};
