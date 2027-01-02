'use client';
import React, { useState } from 'react';
import { TRPCClientError } from '@trpc/client';
import { selectClass, SettingForm, SettingRow } from '@/app/system-status/setting-form';
import { Card } from '@/components/common/card';
import { ErrorMessage } from '@/components/common/error-message';
import { TextInput } from '@/components/forms/text-input';
import { Textarea } from '@/components/ui/textarea';
import { trpc } from '@/utils/trpc';
import {
	AddSshKeysInput,
	ChangeHostnameInput,
	ChangePasswordInput,
	JoinWifiInput,
	type WifiSecurity,
} from '@/zods/host-settings';

type Setting = 'hostname' | 'wifi' | 'password' | 'ssh';

const skipBatch = { trpc: { context: { skipBatch: true } } };

interface FormProps {
	username: string;
	onClose: () => void;
}

const HostnameForm: React.FC<FormProps & { current: string }> = ({ current, ...props }) => {
	const [hostname, setHostname] = useState(current);
	const change = trpc.host.changeHostname.useMutation();
	return (
		<SettingForm
			{...props}
			title="Change hostname"
			description="The printer's name on your network. Its web address changes with it."
			submitLabel="Change hostname"
			schema={ChangeHostnameInput}
			values={{ hostname }}
			onSubmit={async (input) => {
				await change.mutateAsync(input);
				const address = `http://${input.hostname.trim().toLowerCase()}.local/ratos`;
				return (
					<>
						The hostname was changed. The printer&apos;s new address is{' '}
						<a href={address} className="font-semibold text-brand-400 underline">
							{address}
						</a>
						. It can take a minute before it works.
					</>
				);
			}}
		>
			{(errors) => (
				<TextInput
					label="Hostname"
					aria-label="Hostname"
					value={hostname}
					onChange={setHostname}
					error={errors.hostname}
				/>
			)}
		</SettingForm>
	);
};

const PasswordForm: React.FC<FormProps> = (props) => {
	const [newPassword, setNewPassword] = useState('');
	const [repeated, setRepeated] = useState('');
	const change = trpc.host.changePassword.useMutation();
	return (
		<SettingForm
			{...props}
			title="Change password"
			description={`The password ${props.username} uses to log in to the printer over SSH.`}
			submitLabel="Change password"
			schema={ChangePasswordInput}
			values={{ newPassword }}
			onSubmit={async (input) => {
				if (newPassword !== repeated) {
					throw new Error('The new passwords are not the same.');
				}
				await change.mutateAsync(input);
				return 'The password was changed. Use the new one the next time you log in.';
			}}
		>
			{(errors) => (
				<>
					<TextInput
						label="New password"
						aria-label="New password"
						type="password"
						autoComplete="new-password"
						value={newPassword}
						onChange={setNewPassword}
						error={errors.newPassword}
					/>
					<TextInput
						label="Repeat new password"
						aria-label="Repeat new password"
						type="password"
						autoComplete="new-password"
						value={repeated}
						onChange={setRepeated}
					/>
				</>
			)}
		</SettingForm>
	);
};

const SshKeysForm: React.FC<FormProps> = (props) => {
	const [keys, setKeys] = useState('');
	const add = trpc.host.addSshKeys.useMutation();
	return (
		<SettingForm
			{...props}
			title="Add SSH keys"
			description={`Lets you log in as ${props.username} over SSH without a password. Existing keys are kept.`}
			submitLabel="Add keys"
			schema={AddSshKeysInput}
			values={{ keys }}
			onSubmit={async (input) => {
				const added = await add.mutateAsync(input);
				return added === 0
					? 'The printer already had these keys.'
					: `${added} ${added === 1 ? 'key was' : 'keys were'} added. You can now log in over SSH with ${added === 1 ? 'it' : 'them'}.`;
			}}
		>
			{(errors) => (
				<div className="space-y-3">
					<input
						type="file"
						multiple
						accept=".pub,text/plain"
						aria-label="Public key files"
						className="block w-full text-sm text-muted-foreground file:mr-3 file:rounded-md file:border-0 file:bg-zinc-200 file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-zinc-900 dark:file:bg-zinc-800 dark:file:text-zinc-100"
						onChange={async (e) => {
							const files = Array.from(e.currentTarget.files ?? []);
							const contents = await Promise.all(files.map((file) => file.text()));
							setKeys((text) => [text.trim(), ...contents.map((c) => c.trim())].filter((c) => c !== '').join('\n'));
						}}
					/>
					<Textarea
						aria-label="Public keys"
						placeholder="Or paste public keys here, one per line"
						className="min-h-[6rem] break-all font-mono text-xs"
						value={keys}
						onChange={(e) => setKeys(e.currentTarget.value)}
					/>
					{errors.keys && <p className="text-sm text-red-600 dark:text-red-400">{errors.keys}</p>}
				</div>
			)}
		</SettingForm>
	);
};

const OTHER_NETWORK = '';
const WifiForm: React.FC<FormProps & { hostname: string }> = ({ hostname, ...props }) => {
	const networks = trpc.host.wifiNetworks.useQuery(undefined, {
		...skipBatch,
		retry: false,
		refetchOnWindowFocus: false,
	});
	const [selected, setSelected] = useState<string | null>(null);
	const [otherSsid, setOtherSsid] = useState('');
	const [passphrase, setPassphrase] = useState('');
	const join = trpc.host.joinWifi.useMutation();
	const network = networks.data?.find((n) => n.ssid === selected);
	const isOther = selected === OTHER_NETWORK;
	const security: WifiSecurity = network?.security ?? (passphrase === '' ? 'open' : 'wpa');
	const address = `http://${hostname}.local/ratos`;
	return (
		<SettingForm
			{...props}
			title="Change Wi-Fi network"
			description="If the printer can't connect, it goes back to its current network."
			submitLabel="Connect"
			schema={JoinWifiInput}
			values={{
				ssid: isOther ? otherSsid : selected ?? '',
				security,
				passphrase: security === 'open' ? '' : passphrase,
				hidden: isOther,
			}}
			onSubmit={async (input) => {
				try {
					await join.mutateAsync(input);
				} catch (e) {
					// Without an answer from the server, the printer has most likely left this network.
					if (!(e instanceof TRPCClientError) || e.data != null) {
						throw e;
					}
					return (
						<>
							The connection to the printer was lost, which is normal when it changes networks. Connect this device to{' '}
							{input.ssid} and open{' '}
							<a href={address} className="font-semibold text-brand-400 underline">
								{address}
							</a>
							. If the printer could not connect, it is back on its previous network after a minute or two.
						</>
					);
				}
				return `The printer is connected to ${input.ssid}.`;
			}}
		>
			{(errors) => (
				<>
					<div>
						<label
							htmlFor="wifi-network"
							className="block text-sm font-semibold leading-6 text-zinc-700 dark:text-zinc-300"
						>
							Network
						</label>
						<select
							id="wifi-network"
							className={selectClass}
							value={selected ?? 'none'}
							onChange={(e) => {
								setSelected(e.currentTarget.value);
								setPassphrase('');
							}}
						>
							<option value="none" disabled>
								{networks.isLoading ? 'Looking for networks' : 'Choose a network'}
							</option>
							{networks.data?.map((n) => (
								<option key={n.ssid} value={n.ssid} disabled={n.security == null}>
									{n.ssid} ({n.signal}%{n.inUse ? ', connected' : ''}
									{n.security === 'open' ? ', no password' : n.security == null ? ', not supported' : ''})
								</option>
							))}
							<option value={OTHER_NETWORK}>Hidden or other network</option>
						</select>
						{networks.isError && (
							<p className="mt-2 text-sm text-red-600 dark:text-red-400">
								Could not look for networks: {networks.error.message}
							</p>
						)}
						{!isOther && errors.ssid && (
							<p className="mt-2 text-sm text-red-600 dark:text-red-400">Choose a network.</p>
						)}
					</div>
					{isOther && (
						<TextInput
							label="Network name"
							aria-label="Network name"
							value={otherSsid}
							onChange={setOtherSsid}
							error={errors.ssid}
						/>
					)}
					{selected != null && network?.security !== 'open' && (
						<TextInput
							label="Wi-Fi password"
							aria-label="Wi-Fi password"
							help={isOther ? 'Leave this empty if the network has no password.' : undefined}
							type="password"
							autoComplete="off"
							value={passphrase}
							onChange={setPassphrase}
							error={errors.passphrase}
						/>
					)}
				</>
			)}
		</SettingForm>
	);
};

/** The printer's hostname, Wi-Fi network, password and SSH keys. */
export const HostPanel: React.FC = () => {
	const [editing, setEditing] = useState<Setting | null>(null);
	const settings = trpc.host.settings.useQuery(undefined, skipBatch);
	const data = settings.data;
	if (data == null) {
		return settings.isError ? <ErrorMessage>{settings.error.message}</ErrorMessage> : null;
	}
	const form = { username: data.username, onClose: () => setEditing(null) };
	return (
		<section>
			<h2 className="mb-3 text-base font-semibold text-zinc-900 dark:text-zinc-100">Network and login</h2>
			<Card>
				<ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
					<SettingRow name="Hostname" value={data.hostname} onChange={() => setEditing('hostname')} />
					<SettingRow
						name="Wi-Fi"
						value={data.wifi.available ? data.wifi.ssid ?? 'Not connected' : 'No Wi-Fi adapter found'}
						onChange={data.wifi.available ? () => setEditing('wifi') : undefined}
					/>
					<SettingRow name="Password" value={`For ${data.username}`} onChange={() => setEditing('password')} />
					<SettingRow
						name="SSH keys"
						value={data.sshKeyCount === 0 ? 'None' : `${data.sshKeyCount} installed`}
						label="Add"
						onChange={() => setEditing('ssh')}
					/>
				</ul>
			</Card>
			{editing === 'hostname' && <HostnameForm {...form} current={data.hostname} />}
			{editing === 'wifi' && <WifiForm {...form} hostname={data.hostname} />}
			{editing === 'password' && <PasswordForm {...form} />}
			{editing === 'ssh' && <SshKeysForm {...form} />}
		</section>
	);
};
