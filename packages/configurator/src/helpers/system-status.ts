import type { SystemStatus } from '@/server/helpers/system-status';

/** Short descriptions of what the user should act on, empty when nothing needs attention. */
export const getAttentionItems = (status: SystemStatus): string[] => {
	const items: string[] = [];
	if (status.configurator.state === 'outdated') {
		items.push(`RatOS ${status.configurator.expected} is available.`);
	}
	for (const [name, component] of [
		['Kalico', status.kalico],
		['Moonraker', status.moonraker],
	] as const) {
		if (component.state === 'outdated') {
			items.push(`${name} needs an update to match this RatOS version.`);
		} else if (component.state === 'diverged') {
			items.push(`${name} is on a different version history than this RatOS version expects.`);
		}
	}
	const outdatedBoards = status.boards?.filter((b) => b.state === 'outdated').length ?? 0;
	if (outdatedBoards > 0) {
		items.push(outdatedBoards === 1 ? '1 board needs new firmware.' : `${outdatedBoards} boards need new firmware.`);
	}
	return items;
};
