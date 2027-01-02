// src/server/router/index.ts
import { statSync } from 'fs';

import { getBoards, mcuRouter } from '@/server/routers/mcu';
import { promisify } from 'util';
import { exec } from 'child_process';
import { backupsRouter } from '@/server/routers/backups';
import { hostRouter } from '@/server/routers/host';
import { klippyExtensionsRouter } from '@/server/routers/klippy-extensions';
import { moonrakerExtensionsRouter } from '@/server/routers/moonraker-extensions';
import { printerRouter } from '@/server/routers/printer';
import { publicProcedure, router } from '@/server/trpc';
import { ServerCache } from '@/server/helpers/cache';
import { z } from 'zod';
import { getLogger } from '@/server/helpers/logger';
import { PinoLogEvent } from '@/zods/util';
import { analysisRouter } from '@/server/routers/analysis';
import { updateLogsRouter } from '@/server/routers/update-logs';
import { getDebugZipFiles } from '@/pages/api/debug-zip';
import { getInstalledConfiguratorVersion } from '@/server/helpers/version';
import { getSystemStatus } from '@/server/helpers/system-status';
import { hasLastPrinterSettings } from '@/server/helpers/printer-settings';
import { getUpdaterStatus } from '@/server/helpers/updater-state';
import { serverSchema } from '@/env/schema.mjs';

export const appRouter = router({
	clientLog: publicProcedure
		.input(
			z.object({
				level: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']),
				logEvent: PinoLogEvent,
			}),
		)
		.mutation(async ({ input }) => {
			let frontendLogger = getLogger().child({ source: 'frontend' }, { level: input.level });
			for (const binding of input.logEvent.bindings) {
				frontendLogger = frontendLogger.child(binding);
			}
			frontendLogger[input.logEvent.level.label](
				input.logEvent.messages[0],
				input.logEvent.messages[1],
				...input.logEvent.messages.slice(2),
			);
		}),
	version: publicProcedure.query(async () => {
		return await getInstalledConfiguratorVersion(process.env.RATOS_CONFIGURATION_PATH);
	}),
	systemStatus: publicProcedure.query(async () => {
		return await getSystemStatus(serverSchema.parse(process.env), await getBoards());
	}),
	isMachineConfigured: publicProcedure.query(() => hasLastPrinterSettings()),
	// Read-only. The browser starts the updater through Moonraker, so that Moonraker decides who may.
	updaterStatus: publicProcedure.query(async () => {
		return await getUpdaterStatus(serverSchema.parse(process.env).RATOS_DATA_DIR);
	}),
	klipperVersion: publicProcedure.query(async () => {
		return (await promisify(exec)('git describe --tags --always', { cwd: process.env.KLIPPER_DIR }).then(({ stdout }) =>
			stdout.trim(),
		)) as GitVersion;
	}),
	osVersion: publicProcedure.query(async () => {
		if (process.env.NODE_ENV === 'development') {
			return 'DEV';
		}
		const releaseFile = statSync('/etc/ratos-release').isFile() ? '/etc/ratos-release' : '/etc/RatOS-release';
		return await promisify(exec)(`cat ${releaseFile}`).then(({ stdout }) => stdout.trim().replace('RatOS ', ''));
	}),
	ipAddress: publicProcedure.query(async () => {
		// The host's first IPv4 address outside loopback, whichever interface NetworkManager brought up.
		try {
			const { stdout } = await promisify(exec)('ip -4 -o address show scope global');
			for (const line of stdout.split('\n')) {
				const match = line.match(/^\d+:\s+(\S+)\s+inet\s(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\//);
				if (match != null && match[1] !== 'lo') {
					return match[2];
				}
			}
			return 'Unknown IP';
		} catch (e) {
			return 'Unknown IP';
		}
	}),
	resetCache: publicProcedure.mutation(async () => {
		ServerCache.flushAll();
		return {
			result: 'success',
		};
	}),
	kill: publicProcedure.query(async () => {
		process.exit();
	}),
	reboot: publicProcedure.mutation(async () => {
		setTimeout(() => {
			promisify(exec)('reboot');
		}, 500);
		return {
			result: 'success',
		};
	}),
	debugFileList: publicProcedure.query(async () => {
		return await getDebugZipFiles();
	}),
	backups: backupsRouter,
	host: hostRouter,
	mcu: mcuRouter,
	printer: printerRouter,
	'klippy-extensions': klippyExtensionsRouter,
	'moonraker-extensions': moonrakerExtensionsRouter,
	analysis: analysisRouter,
	'update-logs': updateLogsRouter,
});

// export type definition of API
export type AppRouter = typeof appRouter;
