'use client';
import React, { useRef, useState } from 'react';
import { twMerge } from 'tailwind-merge';
import { selectClass, SettingForm } from '@/app/system-status/setting-form';
import { Button } from '@/components/common/button';
import { Card } from '@/components/common/card';
import { ErrorMessage } from '@/components/common/error-message';
import { TextInput } from '@/components/forms/text-input';
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog';
import { Switch } from '@/components/ui/switch';
import { describeSchedule, getSchedule, toCronExpression, WEEKDAYS, type Schedule } from '@/helpers/backup-schedule';
import type { Backup } from '@/server/helpers/backups';
import { getErrorMessage } from '@/utils/exception-handling';
import { getBaseUrl, trpc } from '@/utils/trpc';
import { CronExpression, ProtectedBackupInput, type BackupKind } from '@/zods/backups';

const skipBatch = { trpc: { context: { skipBatch: true } } };
const KEEP_OPTIONS = [1, 3, 5, 10, 20, 50];

const kindLabels: Record<BackupKind, string> = {
	manual: 'Made by hand',
	scheduled: 'Scheduled',
	update: 'Before an update',
	restore: 'Before a restore',
	upload: 'Uploaded',
};

const formatDate = (time: number) =>
	new Date(time).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const formatSize = (bytes: number) =>
	bytes < 1024 ** 2 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;

const Row: React.FC<{ name: string; detail: React.ReactNode; children: React.ReactNode }> = (props) => (
	<li className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-4">
		<div className="min-w-0 flex-1 basis-60">
			<p className="font-medium text-zinc-900 dark:text-zinc-100">{props.name}</p>
			<p className="break-words text-sm text-muted-foreground">{props.detail}</p>
		</div>
		<div className="flex flex-wrap items-center gap-2">{props.children}</div>
	</li>
);

const Field: React.FC<{ id: string; label: string; children: React.ReactNode }> = (props) => (
	<div>
		<label htmlFor={props.id} className="block text-sm font-semibold leading-6 text-zinc-700 dark:text-zinc-300">
			{props.label}
		</label>
		{props.children}
	</div>
);

const ScheduleForm: React.FC<{ expression: string | null; onClose: () => void }> = ({ expression, onClose }) => {
	const [schedule, setSchedule] = useState<Schedule>(() => getSchedule(expression));
	const [error, setError] = useState<string | null>(null);
	const save = trpc.backups.saveSchedule.useMutation();
	const change = (update: Partial<Schedule>) => setSchedule((current) => ({ ...current, ...update }));

	const submit = async (e: React.FormEvent) => {
		e.preventDefault();
		const next = toCronExpression(schedule);
		const parsed = CronExpression.nullable().safeParse(next);
		if (!parsed.success) {
			setError(parsed.error.issues[0].message);
			return;
		}
		setError(null);
		try {
			await save.mutateAsync({ expression: next });
			onClose();
		} catch (e) {
			setError(getErrorMessage(e));
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !save.isLoading && onClose()}>
			<DialogContent noClose={save.isLoading}>
				<DialogHeader>
					<DialogTitle>Scheduled backups</DialogTitle>
					<DialogDescription>
						A backup is only made if the printer is on and not printing at that time. Times are in the printer&apos;s
						time zone.
					</DialogDescription>
				</DialogHeader>
				<form onSubmit={submit} className="space-y-4">
					<Field id="backup-frequency" label="Make a backup">
						<select
							id="backup-frequency"
							className={selectClass}
							value={schedule.frequency}
							onChange={(e) => change({ frequency: e.currentTarget.value as Schedule['frequency'] })}
						>
							<option value="off">Never</option>
							<option value="daily">Every day</option>
							<option value="weekly">Every week</option>
							<option value="custom">Custom (cron)</option>
						</select>
					</Field>
					{schedule.frequency === 'weekly' && (
						<Field id="backup-weekday" label="Day">
							<select
								id="backup-weekday"
								className={selectClass}
								value={schedule.weekday}
								onChange={(e) => change({ weekday: Number(e.currentTarget.value) })}
							>
								{WEEKDAYS.map((day, i) => (
									<option key={day} value={i}>
										{day}
									</option>
								))}
							</select>
						</Field>
					)}
					{(schedule.frequency === 'daily' || schedule.frequency === 'weekly') && (
						<Field id="backup-time" label="Time">
							<input
								id="backup-time"
								type="time"
								required
								className={selectClass}
								value={schedule.time}
								onChange={(e) => change({ time: e.currentTarget.value })}
							/>
						</Field>
					)}
					{schedule.frequency === 'custom' && (
						<TextInput
							label="Cron expression"
							aria-label="Cron expression"
							help="Minute, hour, day of the month, month and day of the week."
							value={schedule.custom}
							onChange={(custom) => change({ custom })}
						/>
					)}
					{error && <ErrorMessage>{error}</ErrorMessage>}
					<DialogFooter className="gap-2 sm:space-x-0">
						<Button variant="outline" type="button" onClick={onClose} disabled={save.isLoading}>
							Cancel
						</Button>
						<Button variant="primary" type="submit" disabled={save.isLoading}>
							{save.isLoading ? 'Saving' : 'Save'}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
};

interface BackupFormProps {
	backup: Backup;
	username: string;
	onClose: () => void;
}

const RestoreForm: React.FC<BackupFormProps> = ({ backup, ...props }) => {
	const restore = trpc.backups.restore.useMutation();
	const manifest = trpc.backups.manifest.useQuery(backup.name, { ...skipBatch, retry: false });
	return (
		<SettingForm
			{...props}
			title="Restore backup"
			description="Replaces the printer's configuration files and Moonraker's database, including print history and Mainsail settings. Klipper and Moonraker restart. The current state is backed up first."
			submitLabel="Restore"
			busyLabel="Restoring"
			schema={ProtectedBackupInput}
			values={{ name: backup.name }}
			onSubmit={async (input) => {
				await restore.mutateAsync(input);
				return 'The backup was restored. Reload Mainsail to see its settings. What was there before is in the newest backup in the list.';
			}}
		>
			{() => (
				<p className="text-sm text-zinc-700 dark:text-zinc-300">
					{manifest.data != null
						? `Made on ${formatDate(manifest.data.createdAt)} on ${manifest.data.hostname}${manifest.data.ratosVersion ? ` with RatOS ${manifest.data.ratosVersion}` : ''}.`
						: manifest.isError
							? manifest.error.message
							: 'Reading the backup.'}
				</p>
			)}
		</SettingForm>
	);
};

const DownloadForm: React.FC<BackupFormProps> = ({ backup, ...props }) => {
	const prepare = trpc.backups.prepareDownload.useMutation();
	return (
		<SettingForm
			{...props}
			title="Download backup"
			description="Keep the file private: it contains Moonraker's logins and everything in your configuration files."
			submitLabel="Download"
			busyLabel="Preparing"
			schema={ProtectedBackupInput}
			values={{ name: backup.name }}
			onSubmit={async (input) => {
				const token = await prepare.mutateAsync(input);
				window.location.assign(`${getBaseUrl()}/api/backups/download?token=${token}`);
				return 'The download has started.';
			}}
		/>
	);
};

type Dialogs = { type: 'schedule' } | { type: 'restore' | 'download' | 'delete'; backup: Backup };

/** Makes, schedules and restores backups of the configuration and Moonraker's database. */
export const BackupPanel: React.FC = () => {
	const [dialog, setDialog] = useState<Dialogs | null>(null);
	const [isUploading, setIsUploading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const fileInput = useRef<HTMLInputElement>(null);
	const status = trpc.backups.status.useQuery(undefined, skipBatch);
	const host = trpc.host.settings.useQuery(undefined, skipBatch);
	const create = trpc.backups.create.useMutation();
	const remove = trpc.backups.delete.useMutation();
	const saveSettings = trpc.backups.saveSettings.useMutation();

	if (status.data == null) {
		return status.isError ? <ErrorMessage>{status.error.message}</ErrorMessage> : null;
	}
	const { backups, settings, schedule, lastScheduled } = status.data;
	const isBusy = create.isLoading || isUploading;

	const attempt = async (fn: () => Promise<unknown>) => {
		setError(null);
		try {
			await fn();
		} catch (e) {
			setError(getErrorMessage(e));
		}
	};
	const upload = async (file: File) => {
		setIsUploading(true);
		await attempt(async () => {
			const response = await fetch(`${getBaseUrl()}/api/backups/upload`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/gzip' },
				body: file,
			});
			if (!response.ok) {
				const answer = await response.json().catch(() => null);
				throw new Error(answer?.error ?? `The upload failed with HTTP ${response.status}.`);
			}
			await status.refetch();
		});
		setIsUploading(false);
	};
	const form = { username: host.data?.username ?? 'the printer', onClose: () => setDialog(null) };
	const keepOptions = Array.from(new Set([...KEEP_OPTIONS, settings.keep])).sort((a, b) => a - b);

	return (
		<section>
			<div className="mb-3 flex flex-wrap items-center justify-between gap-2">
				<h2 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">Backups</h2>
				<div className="flex gap-2">
					<input
						ref={fileInput}
						type="file"
						accept=".gz,application/gzip"
						aria-label="Backup file"
						className="hidden"
						onChange={(e) => {
							const file = e.currentTarget.files?.[0];
							e.currentTarget.value = '';
							if (file) {
								upload(file);
							}
						}}
					/>
					<Button variant="outline" disabled={isBusy} onClick={() => fileInput.current?.click()}>
						{isUploading ? 'Uploading' : 'Upload backup'}
					</Button>
					<Button variant="outline" disabled={isBusy} onClick={() => attempt(() => create.mutateAsync())}>
						{create.isLoading ? 'Backing up' : 'Back up now'}
					</Button>
				</div>
			</div>
			{error && <ErrorMessage className="mb-4">{error}</ErrorMessage>}
			<Card>
				<ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
					<Row name="Back up before updating" detail="Update RatOS makes a backup before it installs anything.">
						<Switch
							aria-label="Back up before updating"
							checked={settings.beforeUpdate}
							disabled={saveSettings.isLoading}
							onCheckedChange={(beforeUpdate) => attempt(() => saveSettings.mutateAsync({ ...settings, beforeUpdate }))}
						/>
					</Row>
					<Row
						name="Scheduled backups"
						detail={
							<>
								{schedule.error ?? describeSchedule(schedule.expression)}
								{schedule.expression != null && lastScheduled?.error != null && (
									<span className="block text-red-600 dark:text-red-400">
										The backup on {formatDate(lastScheduled.at)} failed: {lastScheduled.error}
									</span>
								)}
							</>
						}
					>
						<Button
							variant="outline"
							aria-label="Change scheduled backups"
							disabled={schedule.error != null}
							onClick={() => setDialog({ type: 'schedule' })}
						>
							Change
						</Button>
					</Row>
					<Row name="Backups to keep" detail="Older backups are deleted. Uploaded backups stay until you delete them.">
						<select
							aria-label="Backups to keep"
							className={twMerge(selectClass, 'w-20')}
							value={settings.keep}
							disabled={saveSettings.isLoading}
							onChange={(e) => {
								const keep = Number(e.currentTarget.value);
								attempt(() => saveSettings.mutateAsync({ ...settings, keep }));
							}}
						>
							{keepOptions.map((keep) => (
								<option key={keep} value={keep}>
									{keep}
								</option>
							))}
						</select>
					</Row>
					{backups.length === 0 && (
						<li className="px-4 py-4 text-sm text-muted-foreground">There are no backups yet.</li>
					)}
					{backups.map((backup) => {
						const date = formatDate(backup.createdAt);
						return (
							<Row key={backup.name} name={date} detail={`${kindLabels[backup.kind]} · ${formatSize(backup.size)}`}>
								<Button
									variant="outline"
									aria-label={`Restore backup from ${date}`}
									onClick={() => setDialog({ type: 'restore', backup })}
								>
									Restore
								</Button>
								<Button
									variant="outline"
									aria-label={`Download backup from ${date}`}
									onClick={() => setDialog({ type: 'download', backup })}
								>
									Download
								</Button>
								<Button
									variant="outline"
									aria-label={`Delete backup from ${date}`}
									onClick={() => setDialog({ type: 'delete', backup })}
								>
									Delete
								</Button>
							</Row>
						);
					})}
				</ul>
			</Card>
			{dialog?.type === 'schedule' && <ScheduleForm expression={schedule.expression} onClose={form.onClose} />}
			{dialog?.type === 'restore' && <RestoreForm {...form} backup={dialog.backup} />}
			{dialog?.type === 'download' && <DownloadForm {...form} backup={dialog.backup} />}
			<AlertDialog open={dialog?.type === 'delete'} onOpenChange={(open) => !open && setDialog(null)}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Delete this backup?</AlertDialogTitle>
						<AlertDialogDescription>
							{dialog?.type === 'delete' &&
								`The backup from ${formatDate(dialog.backup.createdAt)} can't be recovered.`}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction
							onClick={() => dialog?.type === 'delete' && attempt(() => remove.mutateAsync(dialog.backup.name))}
						>
							Delete
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</section>
	);
};
