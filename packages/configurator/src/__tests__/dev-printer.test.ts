import { describe, expect, test } from 'vitest';
import { getMockPrinterSettings } from '../../scripts/dev/printer.mjs';
import { SerializedPrinterConfiguration } from '@/zods/printer-configuration';
import { deserializePrinterConfiguration } from '@/server/routers/printer';

describe('the development printer', () => {
	test('has settings the configurator can load', async () => {
		const settings = SerializedPrinterConfiguration.parse(getMockPrinterSettings());
		const config = await deserializePrinterConfiguration(settings);
		expect(config.printer.id).toBe('v-core-4');
		expect(config.controlboard.id).toBe('btt-octopus-11');
		expect(config.toolheads[0].toolboard?.id).toBe('btt-ebb42-12');
	});
});
