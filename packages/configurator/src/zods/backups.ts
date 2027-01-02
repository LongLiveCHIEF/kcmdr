import { z } from 'zod';
import { CurrentPassword } from '@/zods/host-settings';

export const BackupKind = z.enum(['manual', 'scheduled', 'update', 'restore', 'upload']);
export type BackupKind = z.infer<typeof BackupKind>;

const BACKUP_NAME = /^ratos-backup-\d{8}-\d{6}-(manual|scheduled|update|restore|upload)(-\d+)?\.tar\.gz$/;
/** The name of a bundle. Used as a path, so nothing else may pass. */
export const BackupName = z.string().regex(BACKUP_NAME, 'This is not the name of a backup.');

export const getBackupKind = (name: string): BackupKind | null => {
	const kind = BackupKind.safeParse(name.match(BACKUP_NAME)?.[1]);
	return kind.success ? kind.data : null;
};

export const BackupSettings = z.object({
	beforeUpdate: z.boolean().default(true),
	/** Older backups are deleted, except for uploaded ones. */
	keep: z.number().int().min(1).max(100).default(5),
});
export type BackupSettings = z.infer<typeof BackupSettings>;

/** manifest.json in a bundle. Raise `format` when older releases can't restore it correctly. */
export const BACKUP_FORMAT = 1;
export const BackupManifest = z.object({
	format: z.number().int(),
	createdAt: z.number(),
	kind: BackupKind,
	hostname: z.string(),
	ratosVersion: z.string().nullable(),
});
export type BackupManifest = z.infer<typeof BackupManifest>;

const CRON_RANGES = [
	[0, 59],
	[0, 23],
	[1, 31],
	[1, 12],
	[0, 7],
];

const isCronField = (field: string, [min, max]: number[]) =>
	field.split(',').every((part) => {
		const match = part.match(/^(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/);
		if (match == null) {
			return false;
		}
		const [, from, to, step] = match;
		// cron only accepts a step after a range.
		if (step != null && (Number(step) === 0 || (from != null && to == null))) {
			return false;
		}
		const values = [from, to].filter((v) => v != null).map(Number);
		return values.every((v) => v >= min && v <= max) && (values.length < 2 || values[0] <= values[1]);
	});

/** Five numeric cron fields. Written to a crontab, so nothing else may pass. */
export const CronExpression = z
	.string()
	.trim()
	.transform((value) => value.split(/\s+/))
	.refine((fields) => fields.length === 5 && fields.every((field, i) => isCronField(field, CRON_RANGES[i])), {
		message: 'Enter five cron fields, for example "0 3 * * 1" for every Monday at 03:00.',
	})
	.transform((fields) => fields.join(' '));

/** For actions that read or replace what is in a backup, which includes Moonraker's logins. */
export const ProtectedBackupInput = z.object({ currentPassword: CurrentPassword, name: BackupName });
