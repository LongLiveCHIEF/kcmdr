import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import semver from 'semver';
import { getErrorMessage } from '@/utils/exception-handling';

// The updater bundles this module and runs outside the configurator, so don't use the server's logger here.

const GIT_TIMEOUT_MS = 5000;

/**
 * - `current`: matches this RatOS release
 * - `outdated`: Moonraker's update manager can update it
 * - `ahead`: newer than the pinned commit
 * - `diverged`: on a different history than the pinned commit, so Moonraker won't update it
 * - `unknown`: could not be compared
 */
export type ComponentState = 'current' | 'outdated' | 'ahead' | 'diverged' | 'unknown';

export interface ComponentStatus {
	state: ComponentState;
	installed: string | null;
	expected: string | null;
}

/** Runs a read-only git command in a repository. */
export const git = async (repo: string, ...args: string[]) =>
	(await promisify(execFile)('git', ['-C', repo, ...args], { timeout: GIT_TIMEOUT_MS })).stdout.trim();

/** Reads `pinned_commit` from an `[update_manager <name>]` section of a moonraker.conf. */
export const parsePinnedCommit = (moonrakerConf: string, name: string): string | null => {
	let inSection = false;
	for (const line of moonrakerConf.split('\n')) {
		const section = line.match(/^\[(.+?)\]/);
		if (section) {
			inSection = section[1].trim() === `update_manager ${name}`;
			continue;
		}
		const pin = inSection ? line.match(/^pinned_commit\s*[:=]\s*([0-9a-f]+)/i) : null;
		if (pin) {
			return pin[1].toLowerCase();
		}
	}
	return null;
};

/** Compares a repository's checked out commit with its pinned commit, the way Moonraker does. */
export const getRepoStatus = async (
	repo: string,
	pin: string | null,
	warn: (message: string) => void = () => {},
): Promise<ComponentStatus> => {
	let head: string;
	let installed: string;
	try {
		head = await git(repo, 'rev-parse', 'HEAD');
		installed = await git(repo, 'describe', '--tags', '--always', '--abbrev=8');
	} catch (e) {
		warn(`Could not read the installed version of ${repo}: ${getErrorMessage(e)}`);
		return { state: 'unknown', installed: null, expected: pin?.slice(0, 8) ?? null };
	}
	if (pin == null) {
		return { state: 'unknown', installed, expected: null };
	}
	if (head.startsWith(pin)) {
		return { state: 'current', installed, expected: installed };
	}
	let expected = pin.slice(0, 8);
	try {
		expected = await git(repo, 'describe', '--tags', '--always', '--abbrev=8', pin);
	} catch (e) {
		// The pinned commit isn't fetched until Moonraker's next refresh, so its history isn't known yet.
		return { state: 'unknown', installed, expected };
	}
	const isAncestor = (ancestor: string, descendant: string) =>
		git(repo, 'merge-base', '--is-ancestor', ancestor, descendant).then(
			() => true,
			() => false,
		);
	if (await isAncestor(head, pin)) {
		return { state: 'outdated', installed, expected };
	}
	return { state: (await isAncestor(pin, head)) ? 'ahead' : 'diverged', installed, expected };
};

export const getConfiguratorStatus = (installed: string | null, available: string | null): ComponentStatus => {
	const status = { installed, expected: available };
	if (!semver.valid(installed, { loose: true }) || !semver.valid(available, { loose: true })) {
		return { ...status, state: 'unknown' };
	}
	const order = semver.compare(installed!, available!, { loose: true });
	return { ...status, state: order === 0 ? 'current' : order < 0 ? 'outdated' : 'ahead' };
};
