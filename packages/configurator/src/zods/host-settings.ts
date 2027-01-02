import { z } from 'zod';

/** Printable characters only: a line break would end the value where it is handed to the system. */
const singleLine = (schema: z.ZodString) =>
	// eslint-disable-next-line no-control-regex
	schema.regex(/^[^\u0000-\u001f\u007f]*$/, 'This contains characters that can not be used.');

export const CurrentPassword = singleLine(z.string().min(1, 'Enter your current password.').max(512));

export const Hostname = z
	.string()
	.trim()
	.toLowerCase()
	.min(1, 'Enter a hostname.')
	.max(63, 'Use at most 63 characters.')
	.regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, 'Use letters, numbers and hyphens. It can not start or end with a hyphen.');

export const ChangeHostnameInput = z.object({ currentPassword: CurrentPassword, hostname: Hostname });

export const ChangePasswordInput = z.object({
	currentPassword: CurrentPassword,
	newPassword: singleLine(z.string().min(8, 'Use at least 8 characters.').max(256)),
});

export const WifiSecurity = z.enum(['open', 'wpa', 'sae']);
export type WifiSecurity = z.infer<typeof WifiSecurity>;

export const JoinWifiInput = z
	.object({
		currentPassword: CurrentPassword,
		ssid: singleLine(z.string().min(1, 'Enter the name of the network.')).refine(
			(ssid) => new TextEncoder().encode(ssid).length <= 32,
			'A network name has at most 32 bytes.',
		),
		security: WifiSecurity,
		passphrase: singleLine(z.string()),
		hidden: z.boolean(),
	})
	.superRefine(({ security, passphrase }, ctx) => {
		const message =
			security === 'wpa' && !/^([\x20-\x7e]{8,63}|[0-9a-fA-F]{64})$/.test(passphrase)
				? 'A Wi-Fi password has 8 to 63 characters.'
				: security === 'sae' && passphrase === ''
					? 'Enter the Wi-Fi password.'
					: null;
		if (message) {
			ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['passphrase'], message });
		}
	});
export type JoinWifiInput = z.infer<typeof JoinWifiInput>;

const KEY_TYPES = [
	'ssh-ed25519',
	'ssh-rsa',
	'ecdsa-sha2-nistp256',
	'ecdsa-sha2-nistp384',
	'ecdsa-sha2-nistp521',
	'sk-ssh-ed25519@openssh.com',
	'sk-ecdsa-sha2-nistp256@openssh.com',
];

/** The key type is repeated at the start of the key itself, after its length. */
const isPublicKey = (type: string, blob: string) => {
	try {
		const bytes = atob(blob);
		const length = bytes
			.slice(0, 4)
			.split('')
			.reduce((sum, char) => sum * 256 + char.charCodeAt(0), 0);
		return bytes.slice(4, 4 + length) === type && bytes.length > 4 + length;
	} catch (e) {
		return false;
	}
};

/** Splits the contents of one or more .pub files into keys. Throws when a line isn't a public key. */
export const parsePublicKeys = (text: string): string[] => {
	if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) {
		throw new Error('This is a private key. Keep it secret, and use the file that ends in .pub instead.');
	}
	const lines = text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line !== '' && !line.startsWith('#'));
	if (lines.length === 0) {
		throw new Error('Add at least one public key.');
	}
	return lines.map((line) => {
		const [type, blob = '', ...comment] = line.split(/\s+/);
		if (!KEY_TYPES.includes(type) || !isPublicKey(type, blob)) {
			throw new Error(`This is not an SSH public key: ${line.length > 40 ? `${line.slice(0, 40)}…` : line}`);
		}
		return [type, blob, ...comment].join(' ');
	});
};

export const AddSshKeysInput = z.object({
	currentPassword: CurrentPassword,
	keys: z
		.string()
		.max(64 * 1024, 'This is too long.')
		.transform((text, ctx) => {
			try {
				return parsePublicKeys(text);
			} catch (e) {
				ctx.addIssue({ code: z.ZodIssueCode.custom, message: e instanceof Error ? e.message : 'Invalid key.' });
				return z.NEVER;
			}
		}),
});
