'use client';
import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Circle, Loader2, MinusCircle, XCircle, type LucideIcon } from 'lucide-react';
import { twMerge } from 'tailwind-merge';
import { Button } from '@/components/common/button';
import { Card } from '@/components/common/card';
import { ErrorMessage } from '@/components/common/error-message';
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
import { useMoonrakerMutation } from '@/moonraker/hooks';
import type { SystemStatus } from '@/server/helpers/system-status';
import { getErrorMessage } from '@/utils/exception-handling';
import { trpc } from '@/utils/trpc';
import type { UpdaterState, UpdaterStep, UpdaterStepId } from '@/zods/updater';

const IDLE_REFETCH_MS = 30 * 1000;
const RUNNING_REFETCH_MS = 2 * 1000;
const START_TIMEOUT_MS = 20 * 1000;

const stepLabels: Record<UpdaterStepId, string> = {
	check: 'Check the printer',
	backup: 'Back up your settings',
	configurator: 'Update RatOS Configurator',
	kalico: 'Update Kalico',
	moonraker: 'Update Moonraker',
	firmware: 'Flash boards',
	verify: 'Check the result',
};

const stepIcons: Record<UpdaterStep['status'], { Icon: LucideIcon; className: string; label: string }> = {
	pending: { Icon: Circle, className: 'text-zinc-400 dark:text-zinc-600', label: 'Waiting' },
	running: { Icon: Loader2, className: 'animate-spin text-brand-400', label: 'In progress' },
	done: { Icon: CheckCircle2, className: 'text-green-500', label: 'Done' },
	skipped: { Icon: MinusCircle, className: 'text-zinc-400', label: 'Skipped' },
	warning: { Icon: AlertTriangle, className: 'text-yellow-500', label: 'Needs attention' },
	failed: { Icon: XCircle, className: 'text-red-500', label: 'Failed' },
};

const Step: React.FC<{ step: UpdaterStep }> = ({ step }) => {
	const { Icon, className, label } = stepIcons[step.status];
	return (
		<li className="flex gap-3 px-4 py-3">
			<Icon className={twMerge('mt-0.5 h-5 w-5 flex-shrink-0', className)} aria-label={label} />
			<div className="min-w-0">
				<p className="text-sm font-medium text-zinc-900 dark:text-zinc-100">{stepLabels[step.id]}</p>
				{step.message && (
					<p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">{step.message}</p>
				)}
			</div>
		</li>
	);
};

/** Whether the updater has something to do. */
export const isUpdateNeeded = (status: SystemStatus) =>
	[status.configurator, status.kalico, status.moonraker].some((c) => c.state === 'outdated') ||
	(status.boards?.some((b) => b.state === 'outdated' && b.canAutoFlash) ?? false);

const getSummary = (state: UpdaterState, interrupted: boolean): string => {
	if (interrupted) {
		return 'The last update was interrupted. Update again to finish it.';
	}
	switch (state.status) {
		case 'running':
			return 'Updating. Do not turn off the printer. This page may lose its connection for a moment.';
		case 'failed':
			return 'The last update failed. Fix the problem below, then update again to continue.';
		case 'succeeded':
			return state.steps.some((s) => s.status === 'warning')
				? 'The last update finished, but something needs your attention.'
				: 'The last update finished.';
	}
};

export const UpdatePanel: React.FC<{ status: SystemStatus | undefined; onFinished: () => void }> = (props) => {
	const { status, onFinished } = props;
	const [isConfirming, setIsConfirming] = useState(false);
	/** The run that was shown when the user asked for a new one, until the new one shows up. */
	const [requested, setRequested] = useState<{ previousRunId: string | null } | null>(null);
	const [startError, setStartError] = useState<string | null>(null);
	const watchedRunId = useRef<string | null>(null);
	const [needsReload, setNeedsReload] = useState(false);
	const start = useMoonrakerMutation('machine.services.start');

	const updater = trpc.updaterStatus.useQuery(undefined, {
		refetchInterval: (data) =>
			requested != null || data?.state?.status === 'running' ? RUNNING_REFETCH_MS : IDLE_REFETCH_MS,
		// Don't wait for the page's slower queries.
		trpc: { context: { skipBatch: true } },
	});
	const state = updater.data?.state ?? null;
	const interrupted = updater.data?.interrupted ?? false;
	const isRunning = state?.status === 'running' && !interrupted;
	const isStarting = requested != null;

	useEffect(() => {
		if (requested != null && state != null && state.runId !== requested.previousRunId) {
			setRequested(null);
		}
	}, [requested, state]);

	useEffect(() => {
		if (requested == null) {
			return;
		}
		const timeout = setTimeout(() => {
			setRequested(null);
			setStartError('The updater did not start. Check /var/log/ratos-updater.log on the printer.');
		}, START_TIMEOUT_MS);
		return () => clearTimeout(timeout);
	}, [requested]);

	useEffect(() => {
		if (state == null) {
			return;
		}
		if (isRunning) {
			watchedRunId.current = state.runId;
		} else if (watchedRunId.current === state.runId) {
			watchedRunId.current = null;
			// This page still runs the previous release's code.
			setNeedsReload(state.steps.some((s) => s.id === 'configurator' && s.changed));
			onFinished();
		}
	}, [state, isRunning, onFinished]);

	if (updater.data == null) {
		return updater.isError ? <ErrorMessage>{updater.error.message}</ErrorMessage> : null;
	}

	const startUpdate = async () => {
		setIsConfirming(false);
		setStartError(null);
		setRequested({ previousRunId: state?.runId ?? null });
		try {
			await start.mutateAsync({ service: 'ratos-updater' });
		} catch (e) {
			setRequested(null);
			setStartError(`Moonraker could not start the updater: ${getErrorMessage(e)}`);
		}
	};

	const canRetry = state != null && (interrupted || state.status === 'failed');
	const canStart = !isRunning && !isStarting && status != null && (canRetry || isUpdateNeeded(status));

	return (
		<section>
			<h2 className="mb-3 text-base font-semibold text-zinc-900 dark:text-zinc-100">Update</h2>
			<Card>
				<div className="flex flex-wrap items-center justify-between gap-4 px-4 py-4">
					<p className="min-w-0 flex-1 text-sm text-zinc-700 dark:text-zinc-300">
						{!updater.data.installed
							? 'The RatOS updater is not installed on this printer yet. Run `ratos doctor` over SSH once to install it.'
							: isStarting
								? 'Starting the update.'
								: isRunning && updater.isError
									? 'Waiting for the RatOS Configurator to come back.'
									: state != null
										? getSummary(state, interrupted)
										: 'Installs the latest RatOS release with the Kalico and Moonraker versions it expects, and flashes your boards.'}
					</p>
					{needsReload ? (
						<Button variant="primary" onClick={() => window.location.reload()}>
							Reload page
						</Button>
					) : (
						updater.data.installed && (
							<Button variant="primary" disabled={!canStart} onClick={() => setIsConfirming(true)}>
								Update RatOS
							</Button>
						)
					)}
				</div>
				{state != null && !isStarting && (
					<ul className="divide-y divide-zinc-200 border-t border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
						{state.steps.map((step) => (
							<Step key={step.id} step={step} />
						))}
					</ul>
				)}
			</Card>
			{startError && <ErrorMessage className="mt-4">{startError}</ErrorMessage>}
			<AlertDialog open={isConfirming} onOpenChange={setIsConfirming}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Update RatOS?</AlertDialogTitle>
						<AlertDialogDescription>
							This installs the latest RatOS release and the Kalico and Moonraker versions it expects, then flashes the
							connected boards if their firmware is outdated. Klipper restarts, so the heaters turn off and the printer
							has to be homed again. Don&apos;t turn off the printer until it has finished.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction onClick={startUpdate}>Update</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</section>
	);
};
