import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getUpdaterStatePath, readUpdaterState } from '@/server/helpers/updater-state';
import { UpdaterStepId, type UpdaterState, type UpdaterStep } from '@/zods/updater';

const HEARTBEAT_MS = 10 * 1000;

const createState = (): UpdaterState => ({
	runId: randomUUID(),
	status: 'running',
	handoff: false,
	startedAt: Date.now(),
	updatedAt: Date.now(),
	error: null,
	steps: UpdaterStepId.options.map((id) => ({ id, status: 'pending', message: null, changed: false })),
});

/** Keeps updater-state.json up to date, which the System Status page shows. */
export class Progress {
	private heartbeat: NodeJS.Timeout;

	private constructor(
		private readonly file: string,
		private readonly log: (message: string) => void,
		readonly state: UpdaterState,
		/** Whether this continues a run started by the previous release's updater. */
		readonly resumed: boolean,
	) {
		this.save();
		this.heartbeat = setInterval(() => this.save(), HEARTBEAT_MS);
	}

	static async open(dataDir: string, log: (message: string) => void) {
		mkdirSync(dataDir, { recursive: true });
		const previous = await readUpdaterState(dataDir);
		const resumed = previous?.status === 'running' && previous.handoff;
		const fresh = createState();
		const state = resumed
			? {
					...previous,
					handoff: false,
					// The new release may have steps the previous one didn't know.
					steps: fresh.steps.map((step) => previous.steps.find((s) => s.id === step.id) ?? step),
				}
			: fresh;
		return new Progress(getUpdaterStatePath(dataDir), log, state, resumed);
	}

	step(id: UpdaterStepId): UpdaterStep {
		const step = this.state.steps.find((s) => s.id === id);
		if (step == null) {
			throw new Error(`The update has no step named ${id}`);
		}
		return step;
	}

	set(id: UpdaterStepId, update: Partial<Omit<UpdaterStep, 'id'>>) {
		const step = Object.assign(this.step(id), update);
		this.log(`${id}: ${step.status}${step.message ? ` - ${step.message}` : ''}`);
		this.save();
	}

	/** Leaves the run open for the next release's updater. */
	handOver() {
		this.close({ handoff: true });
	}

	succeed() {
		this.close({ status: 'succeeded' });
	}

	fail(error: string) {
		this.log(`failed: ${error}`);
		for (const step of this.state.steps) {
			if (step.status === 'running') {
				Object.assign(step, { status: 'failed', message: error });
			}
		}
		this.close({ status: 'failed', error });
	}

	private close(update: Partial<UpdaterState>) {
		clearInterval(this.heartbeat);
		Object.assign(this.state, update);
		this.save();
	}

	// Synchronous, so that saves can't overtake each other. The rename keeps readers from seeing half a file.
	private save() {
		this.state.updatedAt = Date.now();
		const temporary = path.join(path.dirname(this.file), `.${path.basename(this.file)}.tmp`);
		writeFileSync(temporary, JSON.stringify(this.state, null, '\t'));
		renameSync(temporary, this.file);
	}
}
