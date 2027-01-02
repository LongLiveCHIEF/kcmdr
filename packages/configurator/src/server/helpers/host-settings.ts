import { execFile, spawn } from 'node:child_process';
import { createHash, pbkdf2Sync, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { getScriptRoot } from '@/server/helpers/file-operations';
import { getLogger } from '@/server/helpers/logger';
import { getErrorMessage } from '@/utils/exception-handling';
import type { JoinWifiInput, WifiSecurity } from '@/zods/host-settings';

/** Separates the password that sudo may or may not read from what the script should read. */
const PAYLOAD_MARKER = '--ratos-host-settings--';
const COMMAND_TIMEOUT_MS = 15 * 1000;

export class WrongPasswordError extends Error {
	constructor() {
		super('The current password is wrong.');
	}
}

/**
 * The mock printers' stand-in for the host (scripts/dev). Any other development server runs on the
 * developer's own computer, which must not be changed.
 */
const getMockDir = () => process.env.RATOS_DEV_HOST_DIR;
export const assertHostCanBeChanged = () => {
	if (process.env.NODE_ENV !== 'production' && getMockDir() == null) {
		throw new Error('The development server does not change the computer it runs on. Use a mock printer instead.');
	}
};

/** Runs a command with `input` on stdin, where other users can't see it, unlike in its arguments. */
const run = (command: string, args: string[], input: string) =>
	new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
		const child = spawn(command, args, { env: { ...process.env, LC_ALL: 'C' }, stdio: ['pipe', 'ignore', 'pipe'] });
		let stderr = '';
		child.stderr.on('data', (data) => (stderr += data));
		child.on('error', reject);
		child.on('close', (code) => resolve({ code, stderr: stderr.replace(/^Password: /, '').trim() }));
		// The command may exit without reading its input.
		child.stdin.on('error', () => {});
		child.stdin.end(input);
	});

/**
 * Checks the password of the user the configurator runs as. sudo can't do this: it accepts anything
 * from users who may use it without a password.
 */
const verifyPassword = async (password: string) => {
	const { code, stderr } = await run('su', [os.userInfo().username, '-c', 'true'], `${password}\n`);
	if (code === 0) {
		return;
	}
	if (/authentication failure/i.test(stderr)) {
		throw new WrongPasswordError();
	}
	throw new Error(`The current password could not be checked: ${stderr}`);
};

const runAsRoot = async (password: string, action: 'hostname' | 'password' | 'wifi', payload: string) => {
	const script = path.join(getScriptRoot(), 'host-settings.sh');
	const { code, stderr } = await run(
		'sudo',
		['-k', '-S', '-p', '', script, action],
		`${password}\n${PAYLOAD_MARKER}\n${payload}`,
	);
	if (code !== 0) {
		throw new Error(stderr || `host-settings.sh ${action} failed with exit code ${code}`);
	}
};

let queue: Promise<unknown> = Promise.resolve();
/** Runs one thing at a time, which also keeps passwords from being guessed in parallel. */
const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
	const result = queue.then(fn);
	queue = result.catch(() => {});
	return result;
};

const change = <T>(what: string, password: string, fn: () => Promise<T>): Promise<T> =>
	enqueue(async () => {
		assertHostCanBeChanged();
		await verifyPassword(password);
		getLogger().info(`Changing the host's ${what}`);
		return await fn();
	});

/** Throws a WrongPasswordError unless this is the password of the user the configurator runs as. */
export const checkPassword = (password: string) => enqueue(() => verifyPassword(password));

export const changeHostname = (password: string, hostname: string) =>
	change('hostname', password, () => runAsRoot(password, 'hostname', `${hostname}\n`));

export const changePassword = (password: string, newPassword: string) =>
	change('password', password, () => runAsRoot(password, 'password', `${newPassword}\n`));

const getKeysFile = () => path.join(getMockDir() ?? os.userInfo().homedir, '.ssh', 'authorized_keys');
const readKeysFile = async () => {
	try {
		return await readFile(getKeysFile(), 'utf-8');
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
			return '';
		}
		throw e;
	}
};

/** The keys that aren't in the contents of an authorized_keys file yet, whatever their comment or options. */
export const getNewKeys = (existing: string, keys: string[]) => {
	const known = new Set(existing.split(/\s+/));
	return keys.filter((key) => {
		const blob = key.split(' ')[1];
		const isNew = !known.has(blob);
		known.add(blob);
		return isNew;
	});
};

/** Returns how many of the keys were new. */
export const addSshKeys = (password: string, keys: string[]) =>
	change('SSH keys', password, async () => {
		const file = getKeysFile();
		const existing = await readKeysFile();
		const added = getNewKeys(existing, keys);
		if (added.length > 0) {
			// sshd ignores the file when others can write to it.
			await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
			await chmod(path.dirname(file), 0o700);
			const separator = existing === '' || existing.endsWith('\n') ? '' : '\n';
			const temporary = `${file}.ratos-${randomUUID()}`;
			await writeFile(temporary, `${existing}${separator}${added.join('\n')}\n`, { mode: 0o600 });
			await rename(temporary, file);
		}
		return added.length;
	});

const escapeKeyfileValue = (value: string) => value.replace(/\\/g, '\\\\').replace(/ /g, '\\s');

/** A NetworkManager connection profile. */
export const getWifiProfile = (
	uuid: string,
	{ ssid, security, passphrase, hidden }: Omit<JoinWifiInput, 'currentPassword'>,
) => {
	const ssidBytes = Buffer.from(ssid, 'utf-8');
	const lines = [
		'[connection]',
		`id=ratos-${createHash('sha256').update(ssidBytes).digest('hex').slice(0, 8)}`,
		`uuid=${uuid}`,
		'type=wifi',
		// Preferred over earlier networks, which stay as a fallback.
		'autoconnect-priority=10',
		'[wifi]',
		'mode=infrastructure',
		// As bytes, because some names have a special meaning as text.
		`ssid=${Array.from(ssidBytes, (byte) => `${byte};`).join('')}`,
		`hidden=${hidden}`,
	];
	if (security === 'wpa') {
		const psk = /^[0-9a-fA-F]{64}$/.test(passphrase)
			? passphrase
			: pbkdf2Sync(passphrase, ssidBytes, 4096, 32, 'sha1').toString('hex');
		lines.push('[wifi-security]', 'key-mgmt=wpa-psk', `psk=${psk}`);
	} else if (security === 'sae') {
		lines.push('[wifi-security]', 'key-mgmt=sae', `psk=${escapeKeyfileValue(passphrase)}`);
	}
	return [...lines, '[ipv4]', 'method=auto', '[ipv6]', 'method=auto', ''].join('\n');
};

export const joinWifi = (input: JoinWifiInput) =>
	change('Wi-Fi network', input.currentPassword, async () => {
		const uuid = randomUUID();
		try {
			await runAsRoot(input.currentPassword, 'wifi', `${uuid}\n${getWifiProfile(uuid, input)}`);
		} catch (e) {
			const reason = getErrorMessage(e);
			throw new Error(
				/secrets were required/i.test(reason)
					? `Could not connect to ${input.ssid}. Check the Wi-Fi password.`
					: `Could not connect to ${input.ssid}. ${reason}`,
			);
		}
	});

export interface WifiNetwork {
	ssid: string;
	/** 0 to 100 */
	signal: number;
	/** null when the configurator can't join it, for example because it needs a username. */
	security: WifiSecurity | null;
	inUse: boolean;
}

/** Splits a line of `nmcli -t -e yes`. Colons and backslashes inside the fields are escaped. */
export const splitNmcliLine = (line: string) => {
	const fields = [''];
	for (const [token] of line.matchAll(/\\.|[^]/g)) {
		if (token === ':') {
			fields.push('');
		} else {
			fields[fields.length - 1] += token.length > 1 ? token[1] : token;
		}
	}
	return fields;
};

const nmcli = async (...args: string[]) => {
	const { stdout } = await promisify(execFile)('nmcli', ['-t', '-e', 'yes', ...args], {
		env: { ...process.env, LC_ALL: 'C' },
		timeout: COMMAND_TIMEOUT_MS,
	});
	return stdout
		.split('\n')
		.filter((line) => line !== '')
		.map(splitNmcliLine);
};

const getSecurity = (security: string): WifiSecurity | null => {
	const types = security.split(' ').filter((type) => type !== '' && type !== '--');
	if (types.length === 0) {
		return 'open';
	}
	if (types.includes('802.1X')) {
		return null;
	}
	return types.includes('WPA1') || types.includes('WPA2') ? 'wpa' : types.includes('WPA3') ? 'sae' : null;
};

export const getWifiNetworks = async (rescan: boolean): Promise<WifiNetwork[]> => {
	const rows = await nmcli(
		'-f',
		'IN-USE,SIGNAL,SECURITY,SSID',
		'device',
		'wifi',
		'list',
		'--rescan',
		rescan ? 'auto' : 'no',
	);
	const networks = new Map<string, WifiNetwork>();
	for (const [inUse, signal, security, ssid] of rows) {
		if (!ssid) {
			continue; // hidden
		}
		const known = networks.get(ssid);
		networks.set(ssid, {
			ssid,
			signal: Math.max(known?.signal ?? 0, Number(signal) || 0),
			security: known?.security ?? getSecurity(security),
			inUse: known?.inUse || inUse === '*',
		});
	}
	return Array.from(networks.values()).sort((a, b) => b.signal - a.signal);
};

/** Whether there is a Wi-Fi adapter NetworkManager can use, and the network it is connected to. */
const getWifiStatus = async () => {
	try {
		const devices = await nmcli('-f', 'TYPE,STATE', 'device');
		if (!devices.some(([type, state]) => type === 'wifi' && state !== 'unmanaged')) {
			return { available: false, ssid: null };
		}
		return { available: true, ssid: (await getWifiNetworks(false)).find((n) => n.inUse)?.ssid ?? null };
	} catch (e) {
		getLogger().warn(`Could not read the Wi-Fi status: ${getErrorMessage(e)}`);
		return { available: false, ssid: null };
	}
};

export const getHostSettings = async () => {
	const [{ stdout }, wifi, keys] = await Promise.all([
		promisify(execFile)('hostname', [], { timeout: COMMAND_TIMEOUT_MS }),
		getWifiStatus(),
		readKeysFile().catch((e) => {
			getLogger().warn(`Could not read the SSH keys: ${getErrorMessage(e)}`);
			return '';
		}),
	]);
	return {
		hostname: stdout.trim(),
		username: os.userInfo().username,
		wifi,
		sshKeyCount: keys.split('\n').filter((line) => line.trim() !== '' && !line.trim().startsWith('#')).length,
	};
};
