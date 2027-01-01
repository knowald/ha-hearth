/*
 * Every page reload in the app goes through reloadPage. A module that keeps
 * the page in a state a reload must not start from registers a hook here:
 * the overlay layers take their history entry off with an asynchronous
 * history.back(), and a reload started before that traversal lands is
 * aborted by it. A hook that has to wait returns a promise; with none
 * waiting, the reload starts at once.
 */

type BeforeReload = () => void | Promise<void>;

const beforeReload = new Set<BeforeReload>();

/** Runs `hook` before every reload; returns a function that removes it. */
export function onBeforeReload(hook: BeforeReload): () => void {
	beforeReload.add(hook);
	return () => beforeReload.delete(hook);
}

export function reloadPage(): Promise<void> {
	const waits = [...beforeReload].map((hook) => hook()).filter(Boolean);
	if (!waits.length) {
		location.reload();
		return Promise.resolve();
	}
	return Promise.all(waits).then(() => location.reload());
}

let held = false;
let pending = false;

const REACHABLE_TIMEOUT_MS = 5000;

/**
 * Reloads once Hearth's server answers. Without that check, a reload while the
 * network is down replaces the dashboard with the browser's error page, which a
 * wall panel cannot leave by itself. Returns whether the server answered: the
 * reload is dropped when a hold on reloads began during the check.
 */
export async function reloadWhenReachable(): Promise<boolean> {
	const heldBefore = held;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), REACHABLE_TIMEOUT_MS);
	try {
		const response = await fetch(location.href, {
			cache: 'no-store',
			// a login proxy with an expired session: followed, its page on another
			// origin would read as unreachable, but a reload gets the user there
			redirect: 'manual',
			signal: controller.signal
		});
		if (!response.ok && response.type !== 'opaqueredirect') return false;
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
	}
	if (heldBefore || !held) await reloadPage();
	return true;
}

/*
 * A page reload Home Assistant asks for (the HEARTH `refresh` event). While
 * the dashboard holds reloads, a request waits and runs once the hold ends.
 */

function reload() {
	sessionStorage.setItem('event', 'refresh');
	void reloadPage();
}

/** Whether the dashboard has something open that leaving the page would lose. */
export function reloadsHeld() {
	return held;
}

export function requestReload() {
	if (held) pending = true;
	else reload();
}

export function holdReloads(hold: boolean) {
	held = hold;
	if (held || !pending) return;
	pending = false;
	reload();
}
