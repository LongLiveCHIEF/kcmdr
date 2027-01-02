'use client';
import React from 'react';
import { RefreshCw } from 'lucide-react';
import { Badge, type BadgeProps } from '@/components/common/badge';
import { Button } from '@/components/common/button';
import { Card } from '@/components/common/card';
import { ErrorMessage } from '@/components/common/error-message';
import { Spinner } from '@/components/common/spinner';
import type { ComponentState, ComponentStatus } from '@/server/helpers/component-status';
import type { BoardFirmwareStatus } from '@/server/helpers/system-status';
import { BackupPanel } from '@/app/system-status/backup-panel';
import { HostPanel } from '@/app/system-status/host-panel';
import { isUpdateNeeded, UpdatePanel } from '@/app/system-status/update-panel';
import { trpc } from '@/utils/trpc';

const REFETCH_INTERVAL_MS = 60 * 1000;

const stateBadges: Record<ComponentState, { label: string; color: BadgeProps['color'] }> = {
	current: { label: 'Up to date', color: 'green' },
	outdated: { label: 'Update needed', color: 'yellow' },
	ahead: { label: 'Newer than expected', color: 'sky' },
	diverged: { label: 'Different history', color: 'red' },
	unknown: { label: 'Unknown', color: 'gray' },
};

/** Where to install an update: the button on this page, or Mainsail on printers without the updater. */
const UpdateHint: React.FC<{ suffix?: string }> = ({ suffix = '' }) => {
	const updater = trpc.updaterStatus.useQuery(undefined, { trpc: { context: { skipBatch: true } } });
	if (updater.data?.installed) {
		return <>Use Update RatOS above to update it{suffix}.</>;
	}
	return (
		<>
			<a href="/machine" className="font-semibold text-brand-400 underline">
				Update it in Mainsail
			</a>
			{suffix}.
		</>
	);
};

const Row: React.FC<{
	name: string;
	detail: React.ReactNode;
	state: ComponentState;
	children?: React.ReactNode;
}> = ({ name, detail, state, children }) => (
	<li className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2 px-4 py-4">
		<div className="min-w-0 flex-1">
			<p className="font-medium text-zinc-900 dark:text-zinc-100">{name}</p>
			<p className="break-words text-sm text-muted-foreground">{detail}</p>
			{React.Children.toArray(children).length > 0 && (
				<p className="mt-1 text-sm text-zinc-700 dark:text-zinc-300">{children}</p>
			)}
		</div>
		<Badge color={stateBadges[state].color}>{stateBadges[state].label}</Badge>
	</li>
);

const versionDetail = ({ state, installed, expected }: ComponentStatus, expectedLabel: string) =>
	`Installed: ${installed ?? 'unknown'}` +
	(state !== 'current' && expected != null ? ` · ${expectedLabel}: ${expected}` : '');

const RepoRow: React.FC<{ name: string; status: ComponentStatus; divergedHint: string }> = (props) => {
	const { name, status, divergedHint } = props;
	return (
		<Row name={name} detail={versionDetail(status, 'Expected')} state={status.state}>
			{status.state === 'outdated' && <UpdateHint suffix=" to match this RatOS version" />}
			{status.state === 'ahead' && 'This version has not been tested with this RatOS version.'}
			{status.state === 'diverged' && divergedHint}
			{status.state === 'unknown' &&
				status.installed != null &&
				status.expected != null &&
				'The expected version has not been downloaded yet. Check for updates in Mainsail.'}
		</Row>
	);
};

const BoardRow: React.FC<{ board: BoardFirmwareStatus }> = ({ board }) => (
	<Row
		name={board.boardName ?? board.section}
		detail={`${board.boardName ? `[${board.section}] · ` : ''}Firmware: ${board.firmwareVersion ?? 'unknown'}`}
		state={board.state}
	>
		{board.state === 'outdated' &&
			(board.canAutoFlash
				? 'Its firmware does not match the installed Kalico. Use Help > Flash Connected Boards.'
				: 'Its firmware does not match the installed Kalico. This board has to be flashed manually.')}
	</Row>
);

const Section: React.FC<React.PropsWithChildren<{ title: string }>> = ({ title, children }) => (
	<section>
		<h2 className="mb-3 text-base font-semibold text-zinc-900 dark:text-zinc-100">{title}</h2>
		<Card>{children}</Card>
	</section>
);

/** Leads to the setup wizard, as long as no machine has been configured. */
const ConfigureMachine: React.FC<{ isUpdateNeeded: boolean }> = (props) => {
	const isConfigured = trpc.isMachineConfigured.useQuery(undefined, { trpc: { context: { skipBatch: true } } });
	if (isConfigured.data !== false) {
		return null;
	}
	return (
		<Card className="flex flex-wrap items-center justify-between gap-4 px-4 py-4">
			<div className="min-w-0 flex-1">
				<h2 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">No machine configured</h2>
				<p className="text-sm text-muted-foreground">
					{props.isUpdateNeeded
						? 'Install the update below first, then set up your machine.'
						: 'Set up your machine to start using RatOS.'}
				</p>
			</div>
			<Button variant="primary" href="/wizard">
				Configure New Machine
			</Button>
		</Card>
	);
};

export default function SystemStatusPage() {
	const status = trpc.systemStatus.useQuery(undefined, { refetchInterval: REFETCH_INTERVAL_MS });
	const data = status.data;
	return (
		<div className="mx-auto max-w-4xl space-y-8 px-4">
			<header className="flex flex-wrap items-start justify-between gap-4">
				<div>
					<h1 className="text-xl font-medium text-zinc-900 dark:text-zinc-100">System Status</h1>
					<p className="text-muted-foreground">Your printer&apos;s software, firmware, backups, network and login.</p>
				</div>
				<Button variant="outline" onClick={() => status.refetch()} disabled={status.isFetching} className="gap-2">
					<RefreshCw className="h-4 w-4" /> Refresh
				</Button>
			</header>
			<ConfigureMachine isUpdateNeeded={data != null && isUpdateNeeded(data)} />
			<UpdatePanel status={data} onFinished={() => status.refetch()} />
			{status.isError && <ErrorMessage>{status.error.message}</ErrorMessage>}
			{status.isLoading && <Spinner />}
			{data && (
				<>
					<Section title="Software">
						<ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
							<Row
								name="RatOS Configurator"
								detail={versionDetail(data.configurator, 'Latest')}
								state={data.configurator.state}
							>
								{data.configurator.state === 'outdated' && <UpdateHint />}
							</Row>
							<RepoRow
								name="Kalico"
								status={data.kalico}
								divergedHint="Mainsail can't update it to the expected version. Run `ratos doctor` over SSH."
							/>
							<RepoRow
								name="Moonraker"
								status={data.moonraker}
								divergedHint="Mainsail can't update it to the expected version."
							/>
						</ul>
					</Section>
					<Section title="Board firmware">
						{data.boards && data.boards.length > 0 ? (
							<ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
								{data.boards.map((board) => (
									<BoardRow key={board.section} board={board} />
								))}
							</ul>
						) : (
							<p className="px-4 py-4 text-sm text-muted-foreground">
								{data.boardsError ?? 'Klipper reported no boards.'}
							</p>
						)}
					</Section>
				</>
			)}
			<BackupPanel />
			<HostPanel />
		</div>
	);
}
