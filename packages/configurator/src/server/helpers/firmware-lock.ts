import { TRPCError } from '@trpc/server';
import { queryPrinterState } from '@/server/helpers/klipper';
import { getErrorMessage } from '@/utils/exception-handling';

// Next.js can load this module more than once in one process, so the lock lives on globalThis.
const lock = globalThis as typeof globalThis & { __ratosFirmwareLock?: boolean };

const assertPrinterIsIdle = async () => {
	let state: string | undefined;
	try {
		state = await queryPrinterState();
	} catch (e) {
		throw new TRPCError({
			code: 'PRECONDITION_FAILED',
			message: `Could not check whether the printer is printing, so nothing was flashed. Make sure Moonraker is running and try again. (${getErrorMessage(e)})`,
			cause: e,
		});
	}
	// Klipper being offline or in an error state is fine, flashing is often how that gets fixed.
	if (state === 'printing' || state === 'paused') {
		throw new TRPCError({
			code: 'PRECONDITION_FAILED',
			message: `The printer is ${state}. Flashing stops Klipper, so wait for the print to finish or cancel it first.`,
		});
	}
};

/**
 * Runs `fn` while no other firmware is being compiled or flashed.
 *
 * Throws a CONFLICT error when another run is in progress. With `requireIdlePrinter`, it also throws
 * PRECONDITION_FAILED during a print, or when Moonraker can't be asked.
 */
export const withFirmwareLock = async <T>(
	options: { requireIdlePrinter: boolean },
	fn: () => Promise<T>,
): Promise<T> => {
	if (lock.__ratosFirmwareLock) {
		throw new TRPCError({
			code: 'CONFLICT',
			message: 'Firmware is already being compiled or flashed. Wait for it to finish and try again.',
		});
	}
	lock.__ratosFirmwareLock = true;
	try {
		if (options.requireIdlePrinter) {
			await assertPrinterIsIdle();
		}
		return await fn();
	} finally {
		lock.__ratosFirmwareLock = false;
	}
};
