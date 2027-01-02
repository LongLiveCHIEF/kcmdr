import { z } from 'zod';

/** In the order the updater runs them. */
export const UpdaterStepId = z.enum(['check', 'backup', 'configurator', 'kalico', 'moonraker', 'firmware', 'verify']);
export type UpdaterStepId = z.infer<typeof UpdaterStepId>;

export const UpdaterStep = z.object({
	id: UpdaterStepId,
	status: z.enum(['pending', 'running', 'done', 'skipped', 'warning', 'failed']),
	message: z.string().nullable(),
	/** Whether the step installed something. */
	changed: z.boolean(),
});
export type UpdaterStep = z.infer<typeof UpdaterStep>;

/**
 * Progress of the updater service, which writes it to updater-state.json in RATOS_DATA_DIR.
 *
 * The updater of one release hands over to the updater of the next one through this file, so
 * changes have to stay readable by both.
 */
export const UpdaterState = z.object({
	runId: z.string(),
	status: z.enum(['running', 'succeeded', 'failed']),
	/** Set while the run waits for the updater of a newly installed release to continue it. */
	handoff: z.boolean(),
	startedAt: z.number(),
	/** Refreshed every few seconds while the updater runs. */
	updatedAt: z.number(),
	error: z.string().nullable(),
	steps: z.array(UpdaterStep),
});
export type UpdaterState = z.infer<typeof UpdaterState>;
