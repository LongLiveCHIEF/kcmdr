import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
	addSshKeys,
	changeHostname,
	changePassword,
	getHostSettings,
	getNewKeys,
	getWifiNetworks,
	getWifiProfile,
	joinWifi,
	splitNmcliLine,
	WrongPasswordError,
} from '@/server/helpers/host-settings';
import {
	AddSshKeysInput,
	ChangeHostnameInput,
	ChangePasswordInput,
	JoinWifiInput,
	parsePublicKeys,
} from '@/zods/host-settings';

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHlgvfujBN2goZNWNgrD1q+dYVMkBAnAGmBRgP0WIrlL me@laptop';
const UUID = '00000000-0000-4000-8000-000000000001';
const currentPassword = 'raspberry';

describe('host settings input', () => {
	test('accepts public keys and nothing else', () => {
		expect(parsePublicKeys(`# mine\n\n${KEY}\r\n`)).toEqual([KEY]);
		expect(() => parsePublicKeys('')).toThrow('at least one');
		expect(() => parsePublicKeys('-----BEGIN OPENSSH PRIVATE KEY-----\nabc')).toThrow('private key');
		// Options could run commands
		expect(() => parsePublicKeys(`command="id" ${KEY}`)).toThrow('not an SSH public key');
		expect(() => parsePublicKeys(KEY.replace('ssh-ed25519', 'ssh-rsa'))).toThrow('not an SSH public key');
		expect(() => parsePublicKeys('ssh-ed25519 AAAA')).toThrow('not an SSH public key');
		expect(AddSshKeysInput.safeParse({ currentPassword, keys: 'nope' }).success).toBe(false);
	});

	test('accepts valid hostnames', () => {
		expect(ChangeHostnameInput.parse({ currentPassword, hostname: ' My-Printer2 ' }).hostname).toBe('my-printer2');
		for (const hostname of ['', '-a', 'a-', 'a b', 'a.b', 'a_b', 'a;reboot', 'a\nb', 'a'.repeat(64)]) {
			expect(ChangeHostnameInput.safeParse({ currentPassword, hostname }).success).toBe(false);
		}
	});

	test('rejects line breaks in passwords', () => {
		expect(ChangePasswordInput.safeParse({ currentPassword, newPassword: 'long: enough' }).success).toBe(true);
		expect(ChangePasswordInput.safeParse({ currentPassword, newPassword: 'long\nenough' }).success).toBe(false);
		expect(ChangePasswordInput.safeParse({ currentPassword: 'a\nb', newPassword: 'longenough' }).success).toBe(false);
		expect(ChangePasswordInput.safeParse({ currentPassword, newPassword: 'short' }).success).toBe(false);
	});

	test('checks Wi-Fi passwords for the kind of network', () => {
		const isValid = (security: string, passphrase: string) =>
			JoinWifiInput.safeParse({ currentPassword, ssid: 'net', hidden: false, security, passphrase }).success;
		expect(isValid('open', '')).toBe(true);
		expect(isValid('wpa', 'short')).toBe(false);
		expect(isValid('wpa', 'long enough')).toBe(true);
		expect(isValid('sae', '')).toBe(false);
		expect(isValid('sae', 'short')).toBe(true);
	});
});

describe('Wi-Fi', () => {
	test('splits nmcli output', () => {
		expect(splitNmcliLine('*:82:WPA2 WPA3:a\\:b\\\\')).toEqual(['*', '82', 'WPA2 WPA3', 'a:b\\']);
		expect(splitNmcliLine(':::')).toEqual(['', '', '', '']);
	});

	test('writes connection profiles', () => {
		const profile = getWifiProfile(UUID, { ssid: '1;2', security: 'wpa', passphrase: 'pass word1', hidden: true });
		expect(profile).toContain('ssid=49;59;50;\nhidden=true\n');
		expect(profile).toMatch(/\[wifi-security\]\nkey-mgmt=wpa-psk\npsk=[0-9a-f]{64}\n/);
		expect(profile).not.toContain('pass word1');
		// From `wpa_passphrase IEEE password`, a test vector of the standard
		expect(getWifiProfile(UUID, { ssid: 'IEEE', security: 'wpa', passphrase: 'password', hidden: false })).toContain(
			'psk=f42c6fc52df0ebef9ebb4b90b38a5f902e83fe1b135a70e23aed762e9710a12e',
		);
		expect(getWifiProfile(UUID, { ssid: 'a', security: 'sae', passphrase: ' b\\', hidden: false })).toContain(
			'key-mgmt=sae\npsk=\\sb\\\\\n',
		);
		expect(getWifiProfile(UUID, { ssid: 'a', security: 'open', passphrase: '', hidden: false })).not.toContain(
			'security',
		);
	});
});

test('finds the keys that are new', () => {
	expect(getNewKeys('', [KEY, KEY])).toEqual([KEY]);
	expect(getNewKeys(`no-pty ${KEY} other comment\n`, [KEY])).toEqual([]);
});

describe('changing the host', () => {
	let dir: string;
	const read = (name: string) => readFileSync(path.join(dir, name), 'utf-8');

	beforeEach(() => {
		dir = mkdtempSync(path.join(tmpdir(), 'ratos-host-'));
		writeFileSync(path.join(dir, 'password'), currentPassword);
		writeFileSync(path.join(dir, 'hostname'), 'ratos');
		writeFileSync(path.join(dir, 'wifi'), 'Workshop');
		vi.stubEnv('RATOS_DEV_HOST_DIR', dir);
		vi.stubEnv('PATH', `${path.resolve(__dirname, '../../../scripts/dev/host')}:${process.env.PATH}`);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
	});

	test('needs the current password', async () => {
		await expect(changeHostname('wrong', 'new')).rejects.toThrow(WrongPasswordError);
		await expect(changePassword('wrong', 'new password')).rejects.toThrow(WrongPasswordError);
		await expect(addSshKeys('wrong', [KEY])).rejects.toThrow(WrongPasswordError);
		expect(read('hostname')).toBe('ratos');
		expect(read('password')).toBe(currentPassword);
		expect((await getHostSettings()).sshKeyCount).toBe(0);
	});

	test('never changes the computer of a developer', async () => {
		vi.stubEnv('RATOS_DEV_HOST_DIR', '');
		delete process.env.RATOS_DEV_HOST_DIR;
		await expect(changeHostname(currentPassword, 'new')).rejects.toThrow('development server');
	});

	test('changes the hostname and password', async () => {
		await changeHostname(currentPassword, 'my-printer');
		await changePassword(currentPassword, 'new: $(id) pass');
		expect(read('password')).toBe('new: $(id) pass');
		await expect(changeHostname(currentPassword, 'other')).rejects.toThrow(WrongPasswordError);
		expect((await getHostSettings()).hostname).toBe('my-printer');
	});

	test('adds SSH keys once and keeps existing ones', async () => {
		expect(await addSshKeys(currentPassword, [KEY])).toBe(1);
		writeFileSync(path.join(dir, '.ssh/authorized_keys'), 'ssh-rsa AAAA old', { flag: 'w' });
		expect(await addSshKeys(currentPassword, [KEY])).toBe(1);
		expect(await addSshKeys(currentPassword, [KEY])).toBe(0);
		expect(read('.ssh/authorized_keys')).toBe(`ssh-rsa AAAA old\n${KEY}\n`);
		expect(statSync(path.join(dir, '.ssh')).mode & 0o777).toBe(0o700);
		expect(statSync(path.join(dir, '.ssh/authorized_keys')).mode & 0o777).toBe(0o600);
	});

	test('lists and joins Wi-Fi networks', async () => {
		const networks = await getWifiNetworks(true);
		expect(networks.map(({ ssid, security }) => [ssid, security])).toEqual([
			['Workshop', 'wpa'],
			['Home: upstairs', 'wpa'],
			['Home WPA3', 'sae'],
			['Guest', 'open'],
			['Office', null],
			['Out of range', 'wpa'],
		]);
		const input = { currentPassword, security: 'wpa', passphrase: 'long enough', hidden: false } as const;
		await joinWifi({ ...input, ssid: 'Home: upstairs' });
		expect((await getHostSettings()).wifi).toEqual({ available: true, ssid: 'Home: upstairs' });
		await expect(joinWifi({ ...input, ssid: 'Out of range' })).rejects.toThrow('Could not connect to Out of range.');
	});
});
