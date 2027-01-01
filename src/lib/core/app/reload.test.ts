// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	holdReloads,
	onBeforeReload,
	reloadPage,
	reloadWhenReachable,
	requestReload
} from './reload';

describe('requested reloads', () => {
	const reload = vi.fn();
	const setItem = vi.fn();

	beforeEach(() => {
		vi.stubGlobal('location', { reload });
		vi.stubGlobal('sessionStorage', { setItem });
	});

	afterEach(() => {
		holdReloads(false);
		reload.mockClear();
		setItem.mockClear();
		vi.unstubAllGlobals();
	});

	it('reloads at once when nothing holds it', () => {
		requestReload();
		expect(setItem).toHaveBeenCalledWith('event', 'refresh');
		expect(reload).toHaveBeenCalledOnce();
	});

	it('waits for the hold to end, then reloads once', () => {
		holdReloads(true);
		requestReload();
		requestReload();
		expect(reload).not.toHaveBeenCalled();
		holdReloads(false);
		expect(reload).toHaveBeenCalledOnce();
		holdReloads(false);
		expect(reload).toHaveBeenCalledOnce();
	});

	it('does nothing on release when no reload was asked for', () => {
		holdReloads(true);
		holdReloads(false);
		expect(reload).not.toHaveBeenCalled();
	});
});

describe('reloadPage', () => {
	const reload = vi.fn();

	beforeEach(() => vi.stubGlobal('location', { reload }));

	afterEach(() => {
		reload.mockClear();
		vi.unstubAllGlobals();
	});

	it('runs the hooks first and reloads at once when none waits', () => {
		const order: string[] = [];
		reload.mockImplementation(() => order.push('reload'));
		const remove = onBeforeReload(() => void order.push('hook'));
		void reloadPage();
		expect(order).toEqual(['hook', 'reload']);
		remove();
		void reloadPage();
		expect(order).toEqual(['hook', 'reload', 'reload']);
	});

	it('waits for a hook that returns a promise', async () => {
		let release = () => {};
		const remove = onBeforeReload(() => new Promise<void>((resolve) => (release = resolve)));
		const done = reloadPage();
		await Promise.resolve();
		expect(reload).not.toHaveBeenCalled();
		release();
		await done;
		expect(reload).toHaveBeenCalledOnce();
		remove();
	});
});

describe('reloadWhenReachable', () => {
	const reload = vi.fn();

	beforeEach(() => {
		vi.stubGlobal('location', { reload, href: 'http://localhost/?room=office' });
	});

	afterEach(() => {
		holdReloads(false);
		reload.mockClear();
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it('runs the hooks and reloads once the server answers for this page', async () => {
		const answer = vi.fn(async () => ({ ok: true }));
		vi.stubGlobal('fetch', answer);
		const hook = vi.fn(() => expect(reload).not.toHaveBeenCalled());
		const remove = onBeforeReload(hook);
		expect(await reloadWhenReachable()).toBe(true);
		remove();
		expect(answer).toHaveBeenCalledWith(
			'http://localhost/?room=office',
			expect.objectContaining({ cache: 'no-store', redirect: 'manual' })
		);
		expect(hook).toHaveBeenCalledOnce();
		expect(reload).toHaveBeenCalledOnce();
	});

	it('reloads into the login page of a proxy whose session expired', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => ({ ok: false, type: 'opaqueredirect' }))
		);
		expect(await reloadWhenReachable()).toBe(true);
		expect(reload).toHaveBeenCalledOnce();
	});

	it('drops the reload when editing starts during the check', async () => {
		let answer: (response: { ok: boolean }) => void = () => {};
		vi.stubGlobal(
			'fetch',
			vi.fn(() => new Promise((resolve) => (answer = resolve)))
		);
		const outcome = reloadWhenReachable();
		holdReloads(true);
		answer({ ok: true });
		expect(await outcome).toBe(true);
		holdReloads(false);
		expect(reload).not.toHaveBeenCalled();
	});

	it('reloads when asked to while editing', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => ({ ok: true }))
		);
		holdReloads(true);
		await reloadWhenReachable();
		expect(reload).toHaveBeenCalledOnce();
	});

	it.each([
		['the network is down', async () => Promise.reject(new TypeError('Failed to fetch'))],
		['a proxy answers with an error', async () => ({ ok: false })]
	])('keeps the page when %s', async (_name, answer) => {
		vi.stubGlobal('fetch', vi.fn(answer));
		expect(await reloadWhenReachable()).toBe(false);
		expect(reload).not.toHaveBeenCalled();
	});

	it('stops waiting for a server that never answers', async () => {
		vi.useFakeTimers();
		vi.stubGlobal(
			'fetch',
			vi.fn(
				(_url: string, { signal }: { signal: AbortSignal }) =>
					new Promise((_resolve, reject) =>
						signal.addEventListener('abort', () => reject(signal.reason))
					)
			)
		);
		const outcome = reloadWhenReachable();
		await vi.advanceTimersByTimeAsync(5000);
		expect(await outcome).toBe(false);
		expect(reload).not.toHaveBeenCalled();
	});
});
