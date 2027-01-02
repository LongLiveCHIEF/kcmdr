import { TRPCError } from '@trpc/server';
import { publicProcedure, router } from '@/server/trpc';
import {
	addSshKeys,
	changeHostname,
	changePassword,
	getHostSettings,
	getWifiNetworks,
	joinWifi,
	WrongPasswordError,
} from '@/server/helpers/host-settings';
import { getErrorMessage } from '@/utils/exception-handling';
import { AddSshKeysInput, ChangeHostnameInput, ChangePasswordInput, JoinWifiInput } from '@/zods/host-settings';

/** Passes the message on, and tells the client when the password was wrong. */
export const withErrors = async <T>(fn: () => Promise<T>): Promise<T> => {
	try {
		return await fn();
	} catch (e) {
		throw new TRPCError({
			code: e instanceof WrongPasswordError ? 'UNAUTHORIZED' : 'INTERNAL_SERVER_ERROR',
			message: getErrorMessage(e),
		});
	}
};

/**
 * Settings of the computer the configurator runs on. The configurator has no login, so anyone who can
 * reach it can call these: every change needs the host user's current password.
 */
export const hostRouter = router({
	settings: publicProcedure.query(() => withErrors(getHostSettings)),
	wifiNetworks: publicProcedure.query(() => withErrors(() => getWifiNetworks(true))),
	changeHostname: publicProcedure
		.input(ChangeHostnameInput)
		.mutation(({ input }) => withErrors(() => changeHostname(input.currentPassword, input.hostname))),
	changePassword: publicProcedure
		.input(ChangePasswordInput)
		.mutation(({ input }) => withErrors(() => changePassword(input.currentPassword, input.newPassword))),
	joinWifi: publicProcedure.input(JoinWifiInput).mutation(({ input }) => withErrors(() => joinWifi(input))),
	addSshKeys: publicProcedure
		.input(AddSshKeysInput)
		.mutation(({ input }) => withErrors(() => addSshKeys(input.currentPassword, input.keys))),
});
