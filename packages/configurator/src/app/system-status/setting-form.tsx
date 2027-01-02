'use client';
import React, { useState } from 'react';
import { TRPCClientError } from '@trpc/client';
import type { z } from 'zod';
import { Button } from '@/components/common/button';
import { ErrorMessage } from '@/components/common/error-message';
import { TextInput } from '@/components/forms/text-input';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog';
import { getErrorMessage } from '@/utils/exception-handling';

export const selectClass =
	'block w-full rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm text-zinc-900 shadow-sm dark:border-zinc-100/20 dark:bg-zinc-800 dark:text-zinc-100';

interface SettingFormProps<S extends z.ZodTypeAny> {
	title: string;
	description: string;
	username: string;
	submitLabel: string;
	/** Shown on the button while it works. */
	busyLabel?: string;
	schema: S;
	/** Everything but the current password. */
	values: Omit<z.input<S>, 'currentPassword'>;
	/** Returns what to tell the user. */
	onSubmit: (input: z.input<S>) => Promise<string | React.JSX.Element>;
	onClose: () => void;
	children?: (errors: Record<string, string | undefined>) => React.ReactNode;
}

/** A dialog that asks for the host user's password next to the new value. */
export const SettingForm = <S extends z.ZodTypeAny>(props: SettingFormProps<S>) => {
	const [currentPassword, setCurrentPassword] = useState('');
	const [errors, setErrors] = useState<Record<string, string | undefined>>({});
	const [failure, setFailure] = useState<string | null>(null);
	const [isSaving, setIsSaving] = useState(false);
	const [result, setResult] = useState<string | React.JSX.Element | null>(null);

	const submit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (isSaving) {
			return;
		}
		const input = { ...props.values, currentPassword };
		const parsed = props.schema.safeParse(input);
		setFailure(null);
		if (!parsed.success) {
			setErrors(Object.fromEntries(parsed.error.issues.map((issue) => [issue.path[0], issue.message]).reverse()));
			return;
		}
		setErrors({});
		setIsSaving(true);
		try {
			setResult(await props.onSubmit(input));
		} catch (e) {
			if (e instanceof TRPCClientError && e.data?.code === 'UNAUTHORIZED') {
				setErrors({ currentPassword: e.message });
			} else {
				setFailure(getErrorMessage(e));
			}
		} finally {
			setIsSaving(false);
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !isSaving && props.onClose()}>
			<DialogContent noClose={isSaving}>
				<DialogHeader>
					<DialogTitle>{props.title}</DialogTitle>
					{result == null && <DialogDescription>{props.description}</DialogDescription>}
				</DialogHeader>
				{result != null ? (
					<>
						<div className="text-sm text-zinc-700 dark:text-zinc-300" role="status">
							{result}
						</div>
						<DialogFooter>
							<Button variant="outline" onClick={props.onClose}>
								Close
							</Button>
						</DialogFooter>
					</>
				) : (
					<form onSubmit={submit} className="space-y-4">
						{props.children?.(errors)}
						<TextInput
							label={`Current password of ${props.username}`}
							aria-label="Current password"
							help="The password you use to log in to the printer over SSH."
							type="password"
							autoComplete="current-password"
							value={currentPassword}
							onChange={setCurrentPassword}
							error={errors.currentPassword}
						/>
						{failure && <ErrorMessage>{failure}</ErrorMessage>}
						<DialogFooter className="gap-2 sm:space-x-0">
							<Button variant="outline" type="button" onClick={props.onClose} disabled={isSaving}>
								Cancel
							</Button>
							<Button variant="primary" type="submit" disabled={isSaving}>
								{isSaving ? props.busyLabel ?? 'Saving' : props.submitLabel}
							</Button>
						</DialogFooter>
					</form>
				)}
			</DialogContent>
		</Dialog>
	);
};

export const SettingRow: React.FC<{ name: string; value: string; label?: string; onChange?: () => void }> = (props) => (
	<li className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-4">
		<div className="min-w-0 flex-1">
			<p className="font-medium text-zinc-900 dark:text-zinc-100">{props.name}</p>
			<p className="break-words text-sm text-muted-foreground">{props.value}</p>
		</div>
		{props.onChange && (
			<Button variant="outline" onClick={props.onChange} aria-label={`${props.label ?? 'Change'} ${props.name}`}>
				{props.label ?? 'Change'}
			</Button>
		)}
	</li>
);
