import { get } from 'svelte/store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createConnection,
	ERR_INVALID_AUTH_CALLBACK,
	ERR_CANNOT_CONNECT,
	ERR_INVALID_AUTH,
	ERR_INVALID_HTTPS_TO_HTTP,
	subscribeEntities,
	type Connection
} from 'home-assistant-js-websocket';
import { holdReloads } from '../app/reload';
import {
	authentication,
	authorizedFetch,
	automationEvents,
	connected,
	connection,
	connectionError,
	failedAttempts,
	health,
	persistentNotifications,
	startConnection,
	stopConnection,
	subscribeHearthEvents,
	tokenNeeded
} from './connection';
import { states } from './entities';

vi.mock('home-assistant-js-websocket', async (importOriginal) => ({
	...(await importOriginal<typeof import('home-assistant-js-websocket')>()),
	createConnection: vi.fn(),
	subscribeEntities: vi.fn(),
	subscribeConfig: vi.fn(),
	subscribeServices: vi.fn()
}));

const windowParent = window.parent;

afterEach(() => {
	stopConnection();
	vi.useRealTimers();
	vi.clearAllMocks();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	Object.defineProperty(window, 'parent', { value: windowParent, configurable: true });
	localStorage.clear();
	tokenNeeded.set(false);
	connectionError.set(undefined);
	failedAttempts.set(0);
});

describe('authentication', () => {
	it('keeps the caller retrying when the Home Assistant URL is missing', async () => {
		health.set('connected');
		await expect(authentication({})).rejects.toThrow('Home Assistant URL is not configured');
		expect(get(health)).toBe('lost');
		expect(get(connected)).toBe(false);
	});

	it('keeps a successful socket alive until its owner stops it', async () => {
		vi.useFakeTimers();
		const close = vi.fn();
		const socket = {
			close,
			addEventListener: vi.fn(),
			subscribeMessage: vi.fn(async () => async () => {})
		} as unknown as Connection;
		vi.mocked(createConnection).mockResolvedValue(socket);
		startConnection({ hassUrl: 'http://localhost:8123', token: 'test' });
		await vi.advanceTimersByTimeAsync(10_000);
		expect(createConnection).toHaveBeenCalledOnce();
		expect(get(connection)).toBe(socket);
		expect(close).not.toHaveBeenCalled();
		stopConnection();
		expect(close).toHaveBeenCalledOnce();
		expect(get(connection)).toBeUndefined();
		expect(get(connected)).toBe(false);
	});
});

describe('tokenNeeded', () => {
	const socket = {
		close: vi.fn(),
		addEventListener: vi.fn(),
		subscribeMessage: vi.fn(async () => async () => {})
	} as unknown as Connection;

	it('is set in the companion app without a configured token', async () => {
		vi.stubGlobal('navigator', { userAgent: 'Home Assistant/2026.9 (io.robbie.HomeAssistant)' });
		await expect(authentication({ hassUrl: 'http://localhost:8123' })).rejects.toThrow(
			'A long-lived access token is required'
		);
		expect(get(tokenNeeded)).toBe(true);
	});

	it('is set when Home Assistant rejects the configured token', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.mocked(createConnection).mockRejectedValue(ERR_INVALID_AUTH);
		await expect(
			authentication({ hassUrl: 'http://localhost:8123', token: 'revoked' })
		).rejects.toBe(ERR_INVALID_AUTH);
		expect(get(tokenNeeded)).toBe(true);
	});

	it('stays unset when the socket cannot connect with a configured token', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.mocked(createConnection).mockRejectedValue(ERR_CANNOT_CONNECT);
		await expect(authentication({ hassUrl: 'http://localhost:8123', token: 'test' })).rejects.toBe(
			ERR_CANNOT_CONNECT
		);
		expect(get(tokenNeeded)).toBe(false);
	});

	it('stays unset in a browser that authenticates through OAuth', async () => {
		const navigation = { href: '' };
		vi.stubGlobal('document', { location: navigation });
		void authentication({ hassUrl: 'http://localhost:8123' });
		await vi.waitFor(() => expect(navigation.href).not.toBe(''));
		expect(get(tokenNeeded)).toBe(false);
	});

	it('clears once a connection succeeds', async () => {
		tokenNeeded.set(true);
		vi.mocked(createConnection).mockResolvedValue(socket);
		await authentication({ hassUrl: 'http://localhost:8123', token: 'new' });
		expect(get(tokenNeeded)).toBe(false);
	});
});

describe('connectionError', () => {
	const socket = {
		close: vi.fn(),
		addEventListener: vi.fn(),
		subscribeMessage: vi.fn(async () => async () => {})
	} as unknown as Connection;

	it.each([
		[ERR_CANNOT_CONNECT, 'cannot_connect'],
		[ERR_INVALID_HTTPS_TO_HTTP, 'https_to_http'],
		[ERR_INVALID_AUTH, 'invalid_auth'],
		[new Error('socket exploded'), 'unknown']
	])('names the cause of failure %s', async (failure, code) => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.mocked(createConnection).mockRejectedValue(failure);
		await expect(authentication({ hassUrl: 'http://localhost:8123', token: 'test' })).rejects.toBe(
			failure
		);
		expect(get(connectionError)).toBe(code);
	});

	it('reports the HA app iframe waiting for its panel session', async () => {
		Object.defineProperty(window, 'parent', { configurable: true, value: {} });
		await expect(authentication({ hassUrl: '/' })).rejects.toThrow();
		expect(get(connectionError)).toBe('panel_auth');
	});

	it('counts failed attempts and clears both once a retry connects', async () => {
		vi.useFakeTimers();
		vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.mocked(createConnection)
			.mockRejectedValueOnce(ERR_CANNOT_CONNECT)
			.mockRejectedValueOnce(ERR_CANNOT_CONNECT)
			.mockResolvedValue(socket);
		startConnection({ hassUrl: 'http://localhost:8123', token: 'test' });
		await vi.advanceTimersByTimeAsync(3001);
		expect(get(failedAttempts)).toBe(2);
		expect(get(connectionError)).toBe('cannot_connect');
		await vi.advanceTimersByTimeAsync(3000);
		expect(get(connected)).toBe(true);
		expect(get(failedAttempts)).toBe(0);
		expect(get(connectionError)).toBeUndefined();
	});

	it('starts a new run with a clean slate', async () => {
		vi.useFakeTimers();
		vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.mocked(createConnection).mockRejectedValue(ERR_INVALID_AUTH);
		startConnection({ hassUrl: 'http://localhost:8123', token: 'old' });
		await vi.advanceTimersByTimeAsync(0);
		expect(get(connectionError)).toBe('invalid_auth');
		expect(get(failedAttempts)).toBe(1);
		vi.mocked(createConnection).mockReturnValue(new Promise(() => {}));
		startConnection({ hassUrl: 'http://localhost:8123', token: 'new' });
		expect(get(connectionError)).toBeUndefined();
		expect(get(failedAttempts)).toBe(0);
	});
});

describe('Ingress authentication', () => {
	beforeEach(() => {
		vi.stubGlobal(
			'location',
			new URL(
				'https://example.ui.nabu.casa/api/hassio_ingress/session/?room=living&theme=amber&menu=false#panel'
			)
		);
		vi.mocked(createConnection).mockResolvedValue({
			close: vi.fn(),
			addEventListener: vi.fn(),
			subscribeMessage: vi.fn(async () => async () => {})
		} as unknown as Connection);
	});

	it('redirects to HTTPS OAuth and retains the Ingress callback path, ignoring internal cached tokens', async () => {
		localStorage.hearthTokens = JSON.stringify({
			hassUrl: 'http://homeassistant.local:8123',
			access_token: 'old',
			expires: Date.now() + 60000
		});
		const navigation = { href: '' };
		vi.stubGlobal('document', { location: navigation });
		// getAuth intentionally never resolves after navigating away.
		void authentication({ hassUrl: '/' });
		await vi.waitFor(() => expect(navigation.href).not.toBe(''));
		const authorize = new URL(navigation.href);
		expect(authorize.origin + authorize.pathname).toBe(
			'https://example.ui.nabu.casa/auth/authorize'
		);
		expect(authorize.searchParams.get('redirect_uri')).toBe(
			'https://example.ui.nabu.casa/api/hassio_ingress/session/?auth_callback=1'
		);
		expect(JSON.parse(atob(authorize.searchParams.get('state')!)).hassUrl).toBe(
			'https://example.ui.nabu.casa'
		);
		expect(createConnection).not.toHaveBeenCalled();
	});

	it('exchanges the callback code over HTTPS and connects over WSS', async () => {
		const callback = new URL(location.href);
		callback.searchParams.set('auth_callback', '1');
		callback.searchParams.set('code', 'test-code');
		callback.searchParams.set(
			'state',
			btoa(JSON.stringify({ hassUrl: callback.origin, clientId: callback.origin + '/' }))
		);
		vi.stubGlobal('location', callback);
		vi.spyOn(history, 'replaceState').mockImplementation((_state, _title, url) => {
			vi.stubGlobal('location', new URL(String(url), location.origin));
		});
		const fetch = vi
			.fn()
			.mockResolvedValue(
				new Response(
					JSON.stringify({ access_token: 'access', refresh_token: 'refresh', expires_in: 1800 })
				)
			);
		vi.stubGlobal('fetch', fetch);
		await authentication({ hassUrl: '/' });
		expect(location.search + location.hash).toBe('?room=living&theme=amber&menu=false#panel');
		expect(fetch).toHaveBeenCalledWith(
			'https://example.ui.nabu.casa/auth/token',
			expect.objectContaining({ method: 'POST' })
		);
		expect(vi.mocked(createConnection).mock.calls[0][0]?.auth?.wsUrl).toBe(
			'wss://example.ui.nabu.casa/api/websocket'
		);
	});

	it('rejects a stale internal OAuth callback before attempting an HTTP token exchange', async () => {
		const callback = new URL(location.href);
		callback.searchParams.set('auth_callback', '1');
		callback.searchParams.set('code', 'test-code');
		callback.searchParams.set(
			'state',
			btoa(
				JSON.stringify({
					hassUrl: 'http://homeassistant.local:8123',
					clientId: callback.origin + '/'
				})
			)
		);
		vi.stubGlobal('location', callback);
		vi.spyOn(history, 'replaceState').mockImplementation((_state, _title, url) => {
			vi.stubGlobal('location', new URL(String(url), location.origin));
		});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const fetch = vi.fn();
		vi.stubGlobal('fetch', fetch);
		await expect(authentication({ hassUrl: '/' })).rejects.toBe(ERR_INVALID_AUTH_CALLBACK);
		expect(fetch).not.toHaveBeenCalled();
		expect(location.pathname + location.search + location.hash).toBe(
			'/api/hassio_ingress/session/?room=living&theme=amber&menu=false#panel'
		);
	});

	it('retries a failed socket using saved tokens without redeeming the consumed code again', async () => {
		vi.useFakeTimers();
		const callback = new URL(location.href);
		callback.searchParams.set('auth_callback', '1');
		callback.searchParams.set('code', 'one-time-code');
		callback.searchParams.set(
			'state',
			btoa(JSON.stringify({ hassUrl: callback.origin, clientId: callback.origin + '/' }))
		);
		vi.stubGlobal('location', callback);
		vi.spyOn(history, 'replaceState').mockImplementation((_state, _title, url) => {
			vi.stubGlobal('location', new URL(String(url), location.origin));
		});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const fetch = vi
			.fn()
			.mockResolvedValue(
				new Response(
					JSON.stringify({ access_token: 'access', refresh_token: 'refresh', expires_in: 1800 })
				)
			);
		vi.stubGlobal('fetch', fetch);
		vi.mocked(createConnection).mockRejectedValueOnce(ERR_CANNOT_CONNECT);
		startConnection({ hassUrl: '/' });
		await vi.advanceTimersByTimeAsync(3001);
		expect(fetch).toHaveBeenCalledOnce();
		expect(createConnection).toHaveBeenCalledTimes(2);
		expect(get(connected)).toBe(true);
		expect(location.search + location.hash).toBe('?room=living&theme=amber&menu=false#panel');
	});

	it('removes an invalid code and restarts authorization on retry with a clean Ingress callback path', async () => {
		vi.useFakeTimers();
		const callback = new URL(location.href);
		callback.searchParams.set('auth_callback', '1');
		callback.searchParams.set('code', 'expired-code');
		callback.searchParams.set(
			'state',
			btoa(JSON.stringify({ hassUrl: callback.origin, clientId: callback.origin + '/' }))
		);
		vi.stubGlobal('location', callback);
		vi.spyOn(history, 'replaceState').mockImplementation((_state, _title, url) => {
			vi.stubGlobal('location', new URL(String(url), location.origin));
		});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const fetch = vi.fn().mockResolvedValue(new Response('{}', { status: 400 }));
		vi.stubGlobal('fetch', fetch);
		localStorage.hearthTokens = JSON.stringify({ access_token: 'stale' });
		await expect(authentication({ hassUrl: '/' })).rejects.toBe(ERR_INVALID_AUTH);
		expect(localStorage.hearthTokens).toBeUndefined();
		expect(location.search + location.hash).toBe('?room=living&theme=amber&menu=false#panel');
		const navigation = { href: '' };
		vi.stubGlobal('document', { location: navigation });
		startConnection({ hassUrl: '/' });
		await vi.advanceTimersByTimeAsync(3001);
		expect(fetch).toHaveBeenCalledOnce();
		const redirect = new URL(new URL(navigation.href).searchParams.get('redirect_uri')!);
		expect(redirect.pathname).toBe('/api/hassio_ingress/session/');
		expect([...redirect.searchParams.keys()]).toEqual(['auth_callback']);
		expect(redirect.searchParams.has('code')).toBe(false);
		expect(createConnection).not.toHaveBeenCalled();
	});

	it('uses the parent Home Assistant panel token when embedded as an app', async () => {
		vi.mocked(createConnection).mockResolvedValue({
			close: vi.fn(),
			addEventListener: vi.fn(),
			subscribeMessage: vi.fn(async () => async () => {})
		} as unknown as Connection);
		Object.defineProperty(window, 'parent', {
			configurable: true,
			value: {
				hassConnection: Promise.resolve({
					auth: { data: { access_token: 'panel-token' } }
				})
			}
		});
		const navigation = { href: '' };
		vi.stubGlobal('document', {
			location: navigation,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn()
		});
		await authentication({ hassUrl: '/' });
		expect(navigation.href).toBe('');
		expect(vi.mocked(createConnection).mock.calls[0][0]?.auth?.data?.access_token).toBe(
			'panel-token'
		);
	});

	it('does not start OAuth inside a Home Assistant app iframe', async () => {
		Object.defineProperty(window, 'parent', {
			configurable: true,
			value: {}
		});
		const navigation = { href: '' };
		vi.stubGlobal('document', { location: navigation });
		await expect(authentication({ hassUrl: '/' })).rejects.toThrow(
			'Waiting for Home Assistant panel authentication'
		);
		expect(navigation.href).toBe('');
		expect(createConnection).not.toHaveBeenCalled();
	});

	it.each([
		['https://example.ui.nabu.casa', '/', 'wss://example.ui.nabu.casa/api/websocket'],
		['http://homeassistant.local:8123', '/', 'ws://homeassistant.local:8123/api/websocket'],
		['https://hearth.example.com', 'https://ha.example.com/', 'wss://ha.example.com/api/websocket']
	])(
		'uses the correct WebSocket URL for token authentication from %s',
		async (origin, hassUrl, wsUrl) => {
			vi.stubGlobal('location', new URL(origin + '/api/hassio_ingress/session/'));
			await authentication({ hassUrl, token: 'test' });
			expect(vi.mocked(createConnection).mock.calls[0][0]?.auth?.wsUrl).toBe(wsUrl);
		}
	);
});

describe('authorizedFetch', () => {
	beforeEach(() => {
		vi.mocked(createConnection).mockImplementation(
			async (options) =>
				({
					close: vi.fn(),
					addEventListener: vi.fn(),
					subscribeMessage: vi.fn(async () => async () => {}),
					options
				}) as unknown as Connection
		);
	});

	/** The bearer token one write would be signed with. */
	async function signature() {
		const fetch = vi.fn(async () => new Response('{}'));
		vi.stubGlobal('fetch', fetch);
		await authorizedFetch('/_api/save_config', { method: 'POST' });
		const init = (fetch.mock.calls[0] as unknown[])[1] as RequestInit;
		return new Headers(init.headers).get('Authorization');
	}

	function panel(session: object) {
		Object.defineProperty(window, 'parent', {
			configurable: true,
			value: { hassConnection: Promise.resolve({ auth: session }) }
		});
	}

	it('follows the panel session after its first access token expired', async () => {
		const parent = {
			data: { access_token: 'first' },
			expired: false,
			refreshAccessToken: vi.fn(async () => {
				parent.data.access_token = 'renewed';
				parent.expired = false;
			})
		};
		panel(parent);
		await authentication({ hassUrl: '/' });
		expect(await signature()).toBe('Bearer first');
		// the panel renewed it on its own
		parent.data.access_token = 'second';
		expect(await signature()).toBe('Bearer second');
		// expired, and the panel has not renewed it yet
		parent.expired = true;
		expect(await signature()).toBe('Bearer renewed');
		expect(parent.refreshAccessToken).toHaveBeenCalledOnce();
		const auth = vi.mocked(createConnection).mock.calls[0][0]!.auth!;
		expect(auth.accessToken).toBe('renewed');
	});

	it('signs with the stored token when the browser has no session of its own', async () => {
		await authentication({ hassUrl: 'http://localhost:8123', token: 'screen' });
		expect(await signature()).toBe('Bearer screen');
	});

	it('signs with the panel session rather than a stored token', async () => {
		panel({ data: { access_token: 'administrator' } });
		await authentication({ hassUrl: 'http://localhost:8123', token: 'screen' });
		expect(vi.mocked(createConnection).mock.calls[0][0]?.auth?.accessToken).toBe('screen');
		expect(await signature()).toBe('Bearer administrator');
	});

	it('signs with an earlier OAuth sign-in rather than a stored token', async () => {
		localStorage.hearthTokens = JSON.stringify({
			hassUrl: 'http://localhost:8123',
			clientId: 'http://localhost:5173/',
			access_token: 'signed-in',
			refresh_token: 'refresh',
			expires: Date.now() + 60_000,
			expires_in: 1800
		});
		await authentication({ hassUrl: 'http://localhost:8123', token: 'screen' });
		expect(await signature()).toBe('Bearer signed-in');
	});

	it('keeps a session that arrived while an earlier one failed to renew', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		let fail = () => {};
		panel({
			data: { access_token: 'stale' },
			expired: true,
			refreshAccessToken: () =>
				new Promise((_resolve, reject) => (fail = () => reject(ERR_INVALID_AUTH)))
		});
		await authentication({ hassUrl: 'http://localhost:8123', token: 'screen' });
		const signing = signature();
		panel({ data: { access_token: 'administrator' } });
		await authentication({ hassUrl: 'http://localhost:8123', token: 'screen' });
		fail();
		await signing;
		expect(await signature()).toBe('Bearer administrator');
	});

	it('falls back to the stored token when the session cannot be renewed', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		panel({
			data: { access_token: 'stale' },
			expired: true,
			refreshAccessToken: async () => {
				throw ERR_INVALID_AUTH;
			}
		});
		await authentication({ hassUrl: 'http://localhost:8123', token: 'screen' });
		expect(await signature()).toBe('Bearer screen');
	});
});

describe('subscriptions', () => {
	const REFUSED = { code: 'unauthorized', message: 'Unauthorized' };
	type Deferred = {
		resolve: (unsubscribe: () => Promise<void>) => void;
		reject: (error: unknown) => void;
	};
	type Outcome = 'ok' | typeof REFUSED | Error;

	/** A socket whose subscriptions settle as told, per message type and in call order. */
	function fakeSocket(outcomes: Record<string, Outcome[]>) {
		const listeners: Record<string, () => void> = {};
		const sent: string[] = [];
		const callbacks: Record<string, ((message: unknown) => void)[]> = {};
		const socket = {
			close: vi.fn(),
			addEventListener: vi.fn((name: string, listener: () => void) => {
				listeners[name] = listener;
			}),
			subscribeMessage: vi.fn(
				async (callback: (message: unknown) => void, message: { type: string }) => {
					sent.push(message.type);
					(callbacks[message.type] ??= []).push(callback);
					const outcome = outcomes[message.type]?.shift() ?? 'ok';
					if (outcome !== 'ok') throw outcome;
					return async () => {};
				}
			)
		} as unknown as Connection;
		return { socket, sent, callbacks, fire: (name: string) => listeners[name]() };
	}

	async function connect(outcomes: Record<string, Outcome[]>) {
		const fake = fakeSocket(outcomes);
		vi.mocked(createConnection).mockResolvedValue(fake.socket);
		await authentication({ hassUrl: 'http://localhost:8123', token: 'test' });
		await Promise.resolve();
		return fake;
	}

	const settle = () => new Promise((resolve) => setTimeout(resolve));

	beforeEach(() => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.spyOn(console, 'info').mockImplementation(() => {});
		vi.spyOn(console, 'debug').mockImplementation(() => {});
	});

	it('counts a degraded socket as connected', () => {
		health.set('degraded');
		expect(get(connected)).toBe(true);
		health.set('lost');
		expect(get(connected)).toBe(false);
		health.set('booting');
		expect(get(connected)).toBe(false);
	});

	it('reports automation events as live for an administrator', async () => {
		await connect({});
		await settle();
		expect(get(health)).toBe('connected');
		expect(get(automationEvents)).toBe('live');
	});

	it('stays connected when Home Assistant refuses HEARTH events to a regular user', async () => {
		await connect({ subscribe_trigger: [REFUSED] });
		await settle();
		expect(get(health)).toBe('connected');
		expect(get(automationEvents)).toBe('refused');
		expect(console.error).not.toHaveBeenCalled();
	});

	it('degrades when the HEARTH subscription fails for another reason', async () => {
		await connect({ subscribe_trigger: [new Error('boom')] });
		await settle();
		expect(get(health)).toBe('degraded');
		expect(get(automationEvents)).toBe('pending');
	});

	it('degrades on a failed notification subscription even when events are refused', async () => {
		await connect({
			subscribe_trigger: [REFUSED],
			'persistent_notification/subscribe': [new Error('boom')]
		});
		await settle();
		expect(get(health)).toBe('degraded');
		expect(get(automationEvents)).toBe('refused');
	});

	it('asks again after a reconnect and follows the new answer', async () => {
		const fake = await connect({ subscribe_trigger: ['ok', REFUSED, 'ok'] });
		await settle();
		expect(get(automationEvents)).toBe('live');

		fake.fire('disconnected');
		expect(get(health)).toBe('lost');
		expect(get(automationEvents)).toBe('pending');
		fake.fire('ready');
		await settle();
		expect(get(health)).toBe('connected');
		expect(get(automationEvents)).toBe('refused');

		fake.fire('disconnected');
		fake.fire('ready');
		await settle();
		expect(get(automationEvents)).toBe('live');
		expect(fake.sent.filter((type) => type === 'subscribe_trigger')).toHaveLength(3);
		expect(fake.sent.filter((type) => type === 'persistent_notification/subscribe')).toHaveLength(
			3
		);
	});

	it('recovers from a failed subscription on the next reconnect', async () => {
		const fake = await connect({ 'persistent_notification/subscribe': [new Error('boom')] });
		await settle();
		expect(get(health)).toBe('degraded');
		fake.fire('disconnected');
		fake.fire('ready');
		await settle();
		expect(get(health)).toBe('connected');
	});

	it('leaves the subscriptions to Hearth, not to the library', async () => {
		const fake = await connect({});
		for (const call of vi.mocked(fake.socket.subscribeMessage).mock.calls) {
			expect(call[2]).toEqual({ resubscribe: false });
		}
	});

	it.each([
		['a refusal', (answer: Deferred) => answer.reject(REFUSED)],
		['an acceptance', (answer: Deferred) => answer.resolve(async () => {})]
	])('ignores %s that arrives after the connection was stopped', async (_name, answer) => {
		const fake = fakeSocket({});
		const answers: Record<string, Deferred> = {};
		vi.mocked(fake.socket.subscribeMessage).mockImplementation(
			(_callback: unknown, message: { type: string }) =>
				new Promise((resolve, reject) => (answers[message.type] = { resolve, reject }))
		);
		vi.mocked(createConnection).mockResolvedValue(fake.socket);
		await authentication({ hassUrl: 'http://localhost:8123', token: 'test' });
		stopConnection();
		answer(answers.subscribe_trigger);
		await settle();
		expect(get(automationEvents)).toBe('pending');
	});

	it('drops events and notifications that still arrive for an earlier socket', async () => {
		const fake = await connect({});
		const listener = vi.fn();
		const unsubscribe = subscribeHearthEvents(listener);
		const hearthEvent = { variables: { trigger: { event: { data: { action: 'wake' } } } } };
		const notification = { type: 'current', notifications: { stale: { title: 'Stale' } } };
		persistentNotifications.set({});

		fake.fire('disconnected');
		fake.fire('ready');
		fake.callbacks.subscribe_trigger[0](hearthEvent);
		fake.callbacks['persistent_notification/subscribe'][0](notification);
		expect(listener).not.toHaveBeenCalled();
		expect(get(persistentNotifications)).toEqual({});

		fake.callbacks.subscribe_trigger[1](hearthEvent);
		expect(listener).toHaveBeenCalledOnce();
		unsubscribe();
	});

	it('ignores an answer from before a drop once the socket is back', async () => {
		const answers: ((error: unknown) => void)[] = [];
		const fake = fakeSocket({});
		vi.mocked(fake.socket.subscribeMessage).mockImplementation(
			(_callback: unknown, message: { type: string }) =>
				message.type === 'subscribe_trigger'
					? new Promise((_resolve, reject) => answers.push(reject))
					: Promise.resolve(async () => {})
		);
		vi.mocked(createConnection).mockResolvedValue(fake.socket);
		await authentication({ hassUrl: 'http://localhost:8123', token: 'test' });
		fake.fire('disconnected');
		fake.fire('ready');
		answers[0](new Error('from the old socket'));
		await settle();
		expect(get(health)).toBe('connected');
		expect(get(automationEvents)).toBe('pending');
	});

	it('forgets the answer when the connection stops', async () => {
		await connect({ subscribe_trigger: [REFUSED] });
		await settle();
		stopConnection();
		expect(get(automationEvents)).toBe('pending');
	});
});

describe('recovery', () => {
	type SocketMode = 'answers' | 'silent' | 'refuses' | 'down' | 'stuck';
	let mode: SocketMode;
	let sockets: FakeWebSocket[];

	/** A Home Assistant socket that can fall silent without closing, as on a dropped network. */
	class FakeWebSocket extends EventTarget {
		static OPEN = 1;
		OPEN = 1;
		readyState = 0;
		sent: { id?: number; type: string }[] = [];
		constructor() {
			super();
			sockets.push(this);
			setTimeout(() => {
				if (mode === 'stuck') return;
				if (mode === 'down') return this.close();
				this.readyState = 1;
				this.dispatchEvent(new Event('open'));
			});
		}
		send(data: string) {
			if (mode === 'silent') return;
			const message = JSON.parse(data) as { id?: number; type: string };
			this.sent.push(message);
			if (message.type === 'auth') {
				this.answer(
					mode === 'refuses'
						? { type: 'auth_invalid' }
						: { type: 'auth_ok', ha_version: '2026.12.4' }
				);
			} else if (message.type === 'ping') {
				this.answer({ id: message.id, type: 'pong' });
			} else {
				this.answer({ id: message.id, type: 'result', success: true, result: null });
			}
		}
		answer(message: unknown) {
			setTimeout(() =>
				this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }))
			);
		}
		close() {
			if (this.readyState === 3) return;
			this.readyState = 3;
			// a dead network cannot finish the closing handshake
			if (mode === 'silent') return;
			setTimeout(() => this.dispatchEvent(new Event('close')));
		}
	}

	beforeEach(async () => {
		vi.useFakeTimers();
		for (const method of ['error', 'warn', 'debug'] as const) {
			vi.spyOn(console, method).mockImplementation(() => {});
		}
		mode = 'answers';
		sockets = [];
		vi.stubGlobal('WebSocket', FakeWebSocket);
		const library = await vi.importActual<typeof import('home-assistant-js-websocket')>(
			'home-assistant-js-websocket'
		);
		vi.mocked(createConnection).mockImplementation(library.createConnection);
		vi.mocked(subscribeEntities).mockImplementation((_connection, receive) => {
			receive({});
			return () => {};
		});
	});

	afterEach(() => {
		stopConnection();
		vi.mocked(createConnection).mockReset();
		vi.mocked(subscribeEntities).mockReset();
		states.set(undefined as never);
		holdReloads(false);
	});

	const openSockets = () => sockets.filter((socket) => socket.readyState === 1);

	describe('with a configured token', () => {
		beforeEach(async () => {
			startConnection({ hassUrl: 'http://localhost:8123', token: 'test' });
			await vi.advanceTimersByTimeAsync(100);
			expect(get(health)).toBe('connected');
		});

		it('signs in, then asks for grouped messages under the id the library leaves free', () => {
			const ids = sockets[0].sent.slice(1).map((message) => message.id);
			expect(sockets[0].sent.slice(0, 2)).toEqual([
				{ type: 'auth', access_token: 'test' },
				{ type: 'supported_features', id: 1, features: { coalesce_messages: 1 } }
			]);
			expect(new Set(ids).size).toBe(ids.length);
		});

		it('keeps a socket that answers', async () => {
			await vi.advanceTimersByTimeAsync(10 * 60_000);
			expect(get(health)).toBe('connected');
			expect(sockets).toHaveLength(1);
		});

		it('replaces a socket that falls silent without closing, however long it worked', async () => {
			await vi.advanceTimersByTimeAsync(2 * 60_000);
			mode = 'silent';
			await vi.advanceTimersByTimeAsync(41_000);
			expect(get(health)).toBe('lost');
			mode = 'answers';
			await vi.advanceTimersByTimeAsync(30_000);
			expect(get(health)).toBe('connected');
			expect(openSockets()).toEqual([sockets.at(-1)]);
		});

		it.each([
			['the network returns', () => window.dispatchEvent(new Event('online'))],
			['the page shows again', () => document.dispatchEvent(new Event('visibilitychange'))]
		])('checks the socket as soon as %s', async (_name, wake) => {
			mode = 'silent';
			wake();
			await vi.advanceTimersByTimeAsync(11_000);
			expect(get(health)).toBe('lost');
		});

		it('does not check the socket just because the page was hidden', async () => {
			vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
			mode = 'silent';
			document.dispatchEvent(new Event('visibilitychange'));
			await vi.advanceTimersByTimeAsync(11_000);
			expect(get(health)).toBe('connected');
		});

		it('does not blame a new socket for a check the old one left unanswered', async () => {
			mode = 'silent';
			window.dispatchEvent(new Event('online'));
			await vi.advanceTimersByTimeAsync(5_000);
			mode = 'answers';
			sockets[0].close();
			await vi.advanceTimersByTimeAsync(10_000);
			expect(get(health)).toBe('connected');
			expect(sockets).toHaveLength(2);
			expect(console.warn).not.toHaveBeenCalled();
		});

		it('gives up on a reconnect that stalls during sign-in and tries again', async () => {
			sockets[0].close();
			mode = 'silent';
			await vi.advanceTimersByTimeAsync(5_000);
			expect(get(health)).toBe('lost');
			mode = 'answers';
			await vi.advanceTimersByTimeAsync(20_000);
			expect(get(health)).toBe('connected');
		});

		it('closes the socket of an attempt it gives up, even if that signs in later', async () => {
			sockets[0].close();
			mode = 'silent';
			await vi.advanceTimersByTimeAsync(20_500);
			const late = sockets[1];
			expect(late.readyState).toBe(3);
			mode = 'answers';
			late.answer({ type: 'auth_ok', ha_version: '2026.12.4' });
			await vi.advanceTimersByTimeAsync(5_000);
			expect(get(health)).toBe('connected');
			expect(openSockets()).toHaveLength(1);
		});

		it('allows Home Assistant 20 s to answer the sign-in', async () => {
			sockets[0].close();
			mode = 'silent';
			await vi.advanceTimersByTimeAsync(18_000);
			sockets[1].answer({ type: 'auth_ok', ha_version: '2026.12.4' });
			await vi.advanceTimersByTimeAsync(100);
			expect(get(health)).toBe('connected');
			expect(sockets).toHaveLength(2);
		});

		it('does not log in early when the network changes after a refusal', async () => {
			mode = 'refuses';
			sockets[0].close();
			await vi.advanceTimersByTimeAsync(1_000);
			window.dispatchEvent(new Event('online'));
			await vi.advanceTimersByTimeAsync(25_000);
			expect(sockets).toHaveLength(2);
		});

		it('notices a refusal whose socket never finishes closing', async () => {
			sockets[0].close();
			mode = 'silent';
			await vi.advanceTimersByTimeAsync(1_000);
			sockets[1].answer({ type: 'auth_invalid' });
			await vi.advanceTimersByTimeAsync(28_000);
			expect(sockets).toHaveLength(2);
			mode = 'answers';
			await vi.advanceTimersByTimeAsync(3_000);
			expect(get(health)).toBe('connected');
		});

		it('keeps the lost banner while a new token cannot reach Home Assistant', async () => {
			mode = 'down';
			startConnection({ hassUrl: 'http://localhost:8123', token: 'new' });
			await vi.advanceTimersByTimeAsync(10_000);
			expect(get(health)).toBe('lost');
		});

		it('does not bring back a connection that was replaced while it was reconnecting', async () => {
			sockets[0].close();
			mode = 'silent';
			await vi.advanceTimersByTimeAsync(1_000);
			const abandoned = sockets[1];
			mode = 'answers';
			startConnection({ hassUrl: 'http://localhost:8123', token: 'new' });
			await vi.advanceTimersByTimeAsync(100);
			abandoned.answer({ type: 'auth_ok', ha_version: '2026.12.4' });
			await vi.advanceTimersByTimeAsync(5_000);
			expect(get(health)).toBe('connected');
			expect(abandoned.readyState).toBe(3);
			expect(openSockets()).toEqual([sockets.at(-1)]);
		});

		it('ignores a refusal of a connection that was replaced', async () => {
			sockets[0].close();
			mode = 'silent';
			await vi.advanceTimersByTimeAsync(1_000);
			const abandoned = sockets[1];
			mode = 'answers';
			startConnection({ hassUrl: 'http://localhost:8123', token: 'new' });
			await vi.advanceTimersByTimeAsync(100);
			const replacement = get(connection);
			abandoned.answer({ type: 'auth_invalid' });
			await vi.advanceTimersByTimeAsync(31_000);
			expect(get(connection)).toBe(replacement);
			expect(get(health)).toBe('connected');
		});

		it('starts over after a reconnect was refused, waiting longer each time', async () => {
			mode = 'refuses';
			sockets[0].close();
			await vi.advanceTimersByTimeAsync(1_000);
			const refusedBy = async (seconds: number) => {
				await vi.advanceTimersByTimeAsync(seconds * 1000);
				return sockets.length - 2;
			};
			expect(await refusedBy(28)).toBe(0);
			expect(await refusedBy(2)).toBe(1);
			expect(get(health)).toBe('lost');
			expect(await refusedBy(58)).toBe(1);
			expect(await refusedBy(3)).toBe(2);
			expect(await refusedBy(118)).toBe(2);
			expect(await refusedBy(3)).toBe(3);
			expect(await refusedBy(60 * 60)).toBe(15);
			expect(get(health)).toBe('lost');
			mode = 'answers';
			await vi.advanceTimersByTimeAsync(5 * 60_000);
			expect(get(health)).toBe('connected');
		});

		it('leaves nothing running once stopped', async () => {
			mode = 'refuses';
			sockets[0].close();
			await vi.advanceTimersByTimeAsync(5_000);
			stopConnection();
			const opened = sockets.length;
			await vi.advanceTimersByTimeAsync(10 * 60_000);
			expect(sockets).toHaveLength(opened);
			expect(vi.getTimerCount()).toBe(0);
		});

		it('stops listening for the network and the page once stopped', async () => {
			const watched = [
				[window, 'online'],
				[document, 'visibilitychange']
			] as const;
			const added = watched.map(([target]) => vi.spyOn(target, 'addEventListener'));
			const removed = watched.map(([target]) => vi.spyOn(target, 'removeEventListener'));
			startConnection({ hassUrl: 'http://localhost:8123', token: 'test' });
			await vi.advanceTimersByTimeAsync(100);
			removed.forEach((spy) => spy.mockClear());
			stopConnection();
			watched.forEach(([, type], index) => {
				const listener = added[index].mock.calls.find((call) => call[0] === type)![1];
				expect(removed[index]).toHaveBeenCalledWith(type, listener);
			});
		});
	});

	it('follows up a refused token quickly at first, then backs off', async () => {
		mode = 'refuses';
		startConnection({ hassUrl: 'http://localhost:8123', token: 'wrong' });
		await vi.advanceTimersByTimeAsync(7_000);
		expect(get(failedAttempts)).toBe(3);
		await vi.advanceTimersByTimeAsync(28_000);
		expect(get(failedAttempts)).toBe(3);
		await vi.advanceTimersByTimeAsync(3_000);
		expect(get(failedAttempts)).toBe(4);
	});

	it('ignores the refusal of a first attempt that was replaced', async () => {
		mode = 'silent';
		startConnection({ hassUrl: 'http://localhost:8123', token: 'old' });
		await vi.advanceTimersByTimeAsync(100);
		mode = 'answers';
		startConnection({ hassUrl: 'http://localhost:8123', token: 'new' });
		await vi.advanceTimersByTimeAsync(100);
		sockets[0].answer({ type: 'auth_invalid' });
		await vi.advanceTimersByTimeAsync(100);
		expect(get(tokenNeeded)).toBe(false);
		expect(get(health)).toBe('connected');
	});

	it('does not connect after it was stopped during the first sign-in', async () => {
		mode = 'silent';
		startConnection({ hassUrl: 'http://localhost:8123', token: 'test' });
		await vi.advanceTimersByTimeAsync(100);
		stopConnection();
		sockets[0].answer({ type: 'auth_ok', ha_version: '2026.12.4' });
		await vi.advanceTimersByTimeAsync(100);
		expect(get(connection)).toBeUndefined();
		expect(openSockets()).toEqual([]);
	});

	it('gives up on a socket that never opens', async () => {
		mode = 'stuck';
		startConnection({ hassUrl: 'http://localhost:8123', token: 'test' });
		await vi.advanceTimersByTimeAsync(10_100);
		expect(get(connectionError)).toBe('cannot_connect');
		expect(sockets[0].readyState).toBe(3);
		mode = 'answers';
		await vi.advanceTimersByTimeAsync(3_100);
		expect(get(health)).toBe('connected');
	});

	it('keeps trying every 3 s while Home Assistant is down', async () => {
		mode = 'down';
		startConnection({ hassUrl: 'http://localhost:8123', token: 'test' });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(get(connectionError)).toBe('cannot_connect');
		expect(get(health)).toBe('booting');
		expect(get(failedAttempts)).toBeGreaterThanOrEqual(19);
		mode = 'answers';
		await vi.advanceTimersByTimeAsync(3_100);
		expect(get(health)).toBe('connected');
	});

	it('sends one login when it is started twice in a row', async () => {
		mode = 'refuses';
		startConnection({ hassUrl: 'http://localhost:8123', token: 'test' });
		startConnection({ hassUrl: 'http://localhost:8123', token: 'test' });
		await vi.advanceTimersByTimeAsync(1_000);
		expect(sockets).toHaveLength(1);
	});

	it('sends no login for an attempt that was replaced while it was connecting', async () => {
		mode = 'stuck';
		startConnection({ hassUrl: 'http://localhost:8123', token: 'old' });
		await vi.advanceTimersByTimeAsync(100);
		mode = 'answers';
		startConnection({ hassUrl: 'http://localhost:8123', token: 'new' });
		await vi.advanceTimersByTimeAsync(100);
		sockets[0].dispatchEvent(new Event('open'));
		expect(sockets[0].sent).toEqual([]);
		expect(sockets[0].readyState).toBe(3);
		expect(get(health)).toBe('connected');
	});

	it('backs off while the Home Assistant panel session is refused', async () => {
		Object.defineProperty(window, 'parent', {
			configurable: true,
			value: { hassConnection: Promise.resolve({ auth: { data: { access_token: 'panel' } } }) }
		});
		mode = 'refuses';
		startConnection({ hassUrl: 'http://localhost:8123' });
		await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
		expect(sockets.length).toBeGreaterThan(20);
		expect(sockets.length).toBeLessThan(40);
		mode = 'answers';
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		expect(get(health)).toBe('connected');
	});

	describe('with a saved sign-in', () => {
		const navigation = { href: '' };
		const answer = (status: number) => new Response('{}', { status });

		beforeEach(() => {
			navigation.href = '';
			vi.stubGlobal('document', {
				location: navigation,
				addEventListener: vi.fn(),
				removeEventListener: vi.fn()
			});
		});

		function signedIn(expires: number) {
			localStorage.hearthTokens = JSON.stringify({
				hassUrl: 'http://localhost:8123',
				clientId: 'http://localhost:3000/',
				access_token: 'access',
				refresh_token: 'refresh',
				expires,
				expires_in: 1800
			});
		}

		it('gives up on a token renewal that never answers', async () => {
			signedIn(Date.now() - 1000);
			vi.stubGlobal(
				'fetch',
				vi.fn(() => new Promise(() => {}))
			);
			startConnection({ hassUrl: 'http://localhost:8123' });
			await vi.advanceTimersByTimeAsync(19_000);
			expect(get(failedAttempts)).toBe(0);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(get(failedAttempts)).toBe(1);
			expect(get(connectionError)).toBe('cannot_connect');
			expect(fetch).toHaveBeenCalledTimes(2);
		});

		it('gives up on a code exchange that never answers', async () => {
			const callback = new URL('http://localhost:3000/?auth_callback=1&code=test');
			callback.searchParams.set(
				'state',
				btoa(JSON.stringify({ hassUrl: 'http://localhost:8123', clientId: callback.origin + '/' }))
			);
			vi.stubGlobal('location', callback);
			vi.stubGlobal(
				'fetch',
				vi.fn(() => new Promise(() => {}))
			);
			startConnection({ hassUrl: 'http://localhost:8123' });
			await vi.advanceTimersByTimeAsync(24_000);
			expect(get(failedAttempts)).toBe(1);
			expect(fetch).toHaveBeenCalledTimes(2);
		});

		it('gives the sign-in page a minute to load, then tries again in case leaving was cancelled', async () => {
			startConnection({ hassUrl: 'http://localhost:8123' });
			await vi.advanceTimersByTimeAsync(0);
			expect(navigation.href).toContain('/auth/authorize');
			navigation.href = '';
			await vi.advanceTimersByTimeAsync(59_000);
			expect(navigation.href).toBe('');
			await vi.advanceTimersByTimeAsync(5_000);
			expect(navigation.href).toContain('/auth/authorize');
		});

		it('signs saves with it while a configured token is refused', async () => {
			signedIn(Date.now() + 60 * 60_000);
			startConnection({ hassUrl: 'http://localhost:8123', token: 'screen' });
			await vi.advanceTimersByTimeAsync(100);
			mode = 'refuses';
			sockets[0].close();
			await vi.advanceTimersByTimeAsync(40_000);
			expect(get(health)).toBe('lost');
			const send = vi.fn<typeof fetch>(async () => answer(200));
			vi.stubGlobal('fetch', send);
			await authorizedFetch('/_api/save_config');
			expect(new Headers(send.mock.calls[0][1]?.headers).get('Authorization')).toBe(
				'Bearer access'
			);
		});

		it('is not dropped when a configured token is refused instead', async () => {
			signedIn(Date.now() + 60 * 60_000);
			mode = 'refuses';
			startConnection({ hassUrl: 'http://localhost:8123', token: 'wrong' });
			await vi.advanceTimersByTimeAsync(60 * 60_000);
			expect(localStorage.hearthTokens).toContain('refresh');
		});

		it.each([400, 403])('survives a passing %s while the page starts', async (status) => {
			signedIn(Date.now() - 1000);
			vi.stubGlobal(
				'fetch',
				vi.fn(
					async () => new Response(JSON.stringify({ access_token: 'renewed', expires_in: 1800 }))
				)
			);
			vi.mocked(fetch).mockImplementationOnce(async () => answer(status));
			startConnection({ hassUrl: 'http://localhost:8123' });
			await vi.advanceTimersByTimeAsync(4_000);
			expect(get(health)).toBe('connected');
			expect(navigation.href).toBe('');
		});

		it('soon asks for a new sign-in when the page starts with a revoked one', async () => {
			signedIn(Date.now() - 1000);
			vi.stubGlobal(
				'fetch',
				vi.fn(async () => answer(400))
			);
			startConnection({ hassUrl: 'http://localhost:8123' });
			await vi.advanceTimersByTimeAsync(10_000);
			expect(navigation.href).toContain('/auth/authorize');
			expect(fetch).toHaveBeenCalledTimes(3);
			expect(get(tokenNeeded)).toBe(false);
		});

		it('renews a token that expires while the socket opens instead of sending it', async () => {
			signedIn(Date.now() + 5_000);
			vi.stubGlobal(
				'fetch',
				vi.fn(
					async () => new Response(JSON.stringify({ access_token: 'renewed', expires_in: 1800 }))
				)
			);
			mode = 'stuck';
			startConnection({ hassUrl: 'http://localhost:8123' });
			await vi.advanceTimersByTimeAsync(6_000);
			mode = 'answers';
			sockets[0].dispatchEvent(new Event('open'));
			await vi.advanceTimersByTimeAsync(3_100);
			expect(sockets[0].sent).toEqual([]);
			expect(sockets[1].sent[0]).toEqual({ type: 'auth', access_token: 'renewed' });
			expect(get(health)).toBe('connected');
		});

		it('does not add up refusals with failures in between', async () => {
			signedIn(Date.now() - 1000);
			let renewals = 0;
			vi.stubGlobal(
				'fetch',
				vi.fn(async () => answer(renewals++ % 2 ? 500 : 403))
			);
			startConnection({ hassUrl: 'http://localhost:8123' });
			await vi.advanceTimersByTimeAsync(20 * 60_000);
			expect(renewals).toBeGreaterThan(6);
			expect(localStorage.hearthTokens).toContain('refresh');
			expect(navigation.href).toBe('');
		});

		it('still signs saves while it is refused, and after a long refusal passed', async () => {
			signedIn(Date.now() + 60_000);
			let status = 403;
			const send = vi.fn<typeof fetch>(async () =>
				status === 200
					? new Response(JSON.stringify({ access_token: 'renewed', expires_in: 1800 }))
					: answer(status)
			);
			vi.stubGlobal('fetch', send);
			startConnection({ hassUrl: 'http://localhost:8123' });
			await vi.advanceTimersByTimeAsync(61_000);
			holdReloads(true);
			sockets[0].close();
			await vi.advanceTimersByTimeAsync(12 * 60_000);
			expect(get(health)).toBe('lost');
			expect(localStorage.hearthTokens).toContain('refresh');
			status = 200;
			const signature = async () => {
				await authorizedFetch('/_api/save_config');
				return new Headers(send.mock.lastCall![1]?.headers).get('Authorization');
			};
			expect(await signature()).toBe('Bearer renewed');
			await vi.advanceTimersByTimeAsync(5 * 60_000);
			expect(get(health)).toBe('connected');
			expect(await signature()).toBe('Bearer renewed');
		});

		it('waits for unsaved edits before it asks for a new one', async () => {
			signedIn(Date.now() + 60_000);
			vi.stubGlobal(
				'fetch',
				vi.fn(async () => answer(400))
			);
			startConnection({ hassUrl: 'http://localhost:8123' });
			await vi.advanceTimersByTimeAsync(61_000);
			holdReloads(true);
			sockets[0].close();
			await vi.advanceTimersByTimeAsync(60 * 60_000);
			expect(navigation.href).toBe('');
			holdReloads(false);
			await vi.advanceTimersByTimeAsync(6 * 60_000);
			expect(navigation.href).toContain('/auth/authorize');
		});

		it('does not leave when editing starts during the last refused renewal', async () => {
			signedIn(Date.now() - 1000);
			let refuse = () => {};
			const renewal = vi.fn(async () => answer(400));
			vi.stubGlobal('fetch', renewal);
			startConnection({ hassUrl: 'http://localhost:8123' });
			await vi.advanceTimersByTimeAsync(4_000);
			renewal.mockImplementation(
				() => new Promise((resolve) => (refuse = () => resolve(answer(400))))
			);
			await vi.advanceTimersByTimeAsync(3_000);
			expect(renewal).toHaveBeenCalledTimes(3);
			holdReloads(true);
			refuse();
			await vi.advanceTimersByTimeAsync(10 * 60_000);
			expect(navigation.href).toBe('');
			holdReloads(false);
			await vi.advanceTimersByTimeAsync(3_000);
			expect(navigation.href).toContain('/auth/authorize');
		});

		it('backs off from refused renewals when the socket cannot open either', async () => {
			signedIn(Date.now() + 60_000);
			vi.stubGlobal(
				'fetch',
				vi.fn(async () => answer(403))
			);
			startConnection({ hassUrl: 'http://localhost:8123' });
			await vi.advanceTimersByTimeAsync(61_000);
			mode = 'down';
			sockets[0].close();
			await vi.advanceTimersByTimeAsync(29_000);
			expect(fetch).toHaveBeenCalledOnce();
		});

		it('keeps the sign-in through passing refusals', async () => {
			signedIn(Date.now() + 60_000);
			vi.stubGlobal(
				'fetch',
				vi.fn(async () => answer(403))
			);
			startConnection({ hassUrl: 'http://localhost:8123' });
			await vi.advanceTimersByTimeAsync(61_000);
			expect(get(health)).toBe('connected');
			sockets[0].close();
			await vi.advanceTimersByTimeAsync(3 * 60_000);
			expect(get(health)).toBe('lost');
			expect(localStorage.hearthTokens).toContain('refresh');
			expect(navigation.href).toBe('');
			vi.mocked(fetch).mockImplementation(
				async () => new Response(JSON.stringify({ access_token: 'renewed', expires_in: 1800 }))
			);
			await vi.advanceTimersByTimeAsync(2 * 60_000);
			expect(get(health)).toBe('connected');
		});

		it('asks for a new sign-in once the saved one stays refused', async () => {
			signedIn(Date.now() + 60_000);
			vi.stubGlobal(
				'fetch',
				vi.fn(async () => answer(400))
			);
			startConnection({ hassUrl: 'http://localhost:8123' });
			await vi.advanceTimersByTimeAsync(61_000);
			sockets[0].close();
			await vi.advanceTimersByTimeAsync(8 * 60_000);
			expect(navigation.href).toBe('');
			await vi.advanceTimersByTimeAsync(60_000);
			expect(localStorage.hearthTokens).toBeUndefined();
			expect(navigation.href).toContain('/auth/authorize');
		});
	});
});
