import { derived, get, writable } from 'svelte/store';
import {
	createConnection,
	createLongLivedTokenAuth,
	ERR_CANNOT_CONNECT,
	ERR_CONNECTION_LOST,
	ERR_HASS_HOST_REQUIRED,
	ERR_INVALID_AUTH,
	ERR_INVALID_AUTH_CALLBACK,
	ERR_INVALID_HTTPS_TO_HTTP,
	Auth,
	getAuth,
	MSG_TYPE_AUTH_INVALID,
	MSG_TYPE_AUTH_OK,
	subscribeConfig,
	subscribeEntities,
	subscribeServices,
	type AuthData,
	type Connection,
	type ConnectionOptions,
	type HaWebSocket,
	type HassConfig,
	type HassServices
} from 'home-assistant-js-websocket';
import type { Configuration, PersistentNotification } from '../app/configuration';
import { reloadsHeld, requestReload } from '../app/reload';
import { states } from './entities';

/*
 * The one Home Assistant connection. Everything that reaches the server goes
 * through the stores and functions here: the dashboards never create their own
 * connection or subscriptions.
 */

export const connection = writable<Connection | undefined>();
export const config = writable<HassConfig>();
export const services = writable<HassServices>();

/**
 * booting: no connection has succeeded yet
 * connected: socket open and no subscription is known to have failed
 * degraded: socket open but a subscription failed, so some data is stale.
 *   A HEARTH events subscription that Home Assistant refuses because the user
 *   is not an administrator does not count; see `automationEvents`.
 * lost: the socket dropped and the library is reconnecting
 */
export type ConnectionHealth = 'booting' | 'connected' | 'degraded' | 'lost';
export const health = writable<ConnectionHealth>('booting');

/** Whether the websocket can carry a request: a degraded socket is open, only some subscription failed. */
export function isSocketOpen(state: ConnectionHealth): boolean {
	return state === 'connected' || state === 'degraded';
}

/** True while the socket is open; the guard for sending commands and reading data. */
export const connected = derived(health, isSocketOpen);

/**
 * Whether HEARTH events from automations reach this connection. Home Assistant
 * only lets administrators subscribe to them, so a regular user is refused.
 * Pending is anything not confirmed for the current socket: connecting,
 * offline, or a subscription that failed for another reason.
 */
export type AutomationEvents = 'pending' | 'live' | 'refused';
export const automationEvents = writable<AutomationEvents>('pending');

/** Latest HEARTH trigger event name, for surfaces that react to remote commands. */
export const event = writable<string | undefined>();

export const persistentNotifications = writable<Record<string, PersistentNotification>>({});

type TriggerListener = (trigger: string) => void;
const triggerListeners = new Set<TriggerListener>();

/** Runs `listener` for every HEARTH trigger event, including repeats of the same name. */
export function subscribeHassTriggers(listener: TriggerListener): () => void {
	triggerListeners.add(listener);
	return () => triggerListeners.delete(listener);
}

type HearthEventListener = (data: Record<string, unknown>) => void;
const hearthEventListeners = new Set<HearthEventListener>();

/** Runs `listener` with the data of every HEARTH event, whatever it carries. */
export function subscribeHearthEvents(listener: HearthEventListener): () => void {
	hearthEventListeners.add(listener);
	return () => hearthEventListeners.delete(listener);
}

const tokenStorage = {
	async loadTokens() {
		try {
			const raw = localStorage.hearthTokens;
			// guard against a missing key or the literal "null"/"undefined" string
			if (!raw || raw === 'null' || raw === 'undefined') return undefined;
			const tokens = JSON.parse(raw);
			// treat a value that isn't actually a token object as no tokens
			if (!tokens?.access_token && !tokens?.refresh_token) return undefined;
			return tokens;
		} catch {
			// corrupt json in localStorage, treat as no tokens
			return undefined;
		}
	},
	saveTokens(tokens: AuthData | null) {
		localStorage.hearthTokens = JSON.stringify(tokens);
	},
	clearTokens() {
		localStorage.removeItem('hearthTokens');
	}
};

/**
 * True while only a new long-lived token can get past authentication: the
 * companion app, where the auth redirect flow does not work, or a configured
 * token that Home Assistant rejects. Cleared once a connection succeeds.
 */
export const tokenNeeded = writable(false);

/**
 * The signed-in user's own session while a stored token runs the connection:
 * the Home Assistant panel this page is embedded in, or an earlier OAuth
 * sign-in in this browser. Writes are signed with it, so a stored token for a
 * regular user does not keep an administrator from changing server settings.
 */
let session: Auth | undefined;

async function freshToken(auth: Auth): Promise<string> {
	if (auth.expired) await auth.refreshAccessToken();
	return auth.accessToken;
}

/**
 * fetch for Hearth's own writes, which the server only accepts with a Home
 * Assistant access token: the user's own session when there is one, otherwise
 * the token this screen's connection uses, renewed first when it expired.
 * Without a connection the request goes unsigned and the server refuses it.
 */
export async function authorizedFetch(input: string, init: RequestInit = {}): Promise<Response> {
	let token: string | undefined;
	const signer = session;
	if (signer) {
		try {
			token = await freshToken(signer);
		} catch (error) {
			console.warn(
				'The signed-in session could not be renewed, signing with the stored token',
				error
			);
			// a reconnect may have brought a new session while this one was renewed
			if (session === signer) session = undefined;
		}
	}
	const auth = get(connection)?.options?.auth;
	if (token === undefined && auth) token = await freshToken(auth);
	const headers = new Headers(init.headers);
	if (token !== undefined) headers.set('Authorization', `Bearer ${token}`);
	return fetch(input, { ...init, headers });
}

/**
 * Why the latest attempt failed, cleared when a new run starts or a connection
 * succeeds. invalid_auth covers a rejected token and a failed OAuth exchange;
 * panel_auth is the HA app iframe still waiting for its parent session.
 */
export type ConnectionError =
	'cannot_connect' | 'https_to_http' | 'invalid_auth' | 'panel_auth' | 'unknown';
export const connectionError = writable<ConnectionError | undefined>();

/** Failed attempts in a row for the current run; reset when it starts or succeeds. */
export const failedAttempts = writable(0);

const PANEL_AUTH_PENDING = 'Waiting for Home Assistant panel authentication';
const SIGN_IN_POSTPONED = 'Waiting for unsaved edits before signing in again';

interface ParentAuth {
	data?: { access_token?: string };
	expired?: boolean;
	refreshAccessToken?: () => Promise<void>;
}

/**
 * HA's /app/<slug> panel embeds this page in a same-origin iframe and exposes
 * the already-authenticated frontend session as window.parent.hassConnection.
 * Reusing that session skips OAuth, which cannot complete inside the iframe
 * (HA's authorize page reports Invalid redirect URI).
 */
async function parentHassAuth(): Promise<ParentAuth | undefined> {
	if (typeof window === 'undefined' || window.parent === window) return;
	try {
		const pending = (window.parent as Window & { hassConnection?: Promise<{ auth?: ParentAuth }> })
			.hassConnection;
		if (!pending) return;
		const session = await Promise.race([
			pending,
			new Promise<undefined>((resolve) => {
				setTimeout(() => resolve(undefined), 2000);
			})
		]);
		const token = session?.auth?.data?.access_token;
		return typeof token === 'string' && token.length > 0 ? session!.auth : undefined;
	} catch {
		return;
	}
}

/**
 * An Auth for `hassUrl` that follows the panel's session. Its access token
 * expires after about 30 minutes; the panel renews it, and so does this when
 * it finds it expired first, so reconnects and saves never send a stale one.
 */
function followParentAuth(hassUrl: string, parent: ParentAuth): Auth {
	const auth = createLongLivedTokenAuth(hassUrl, parent.data?.access_token ?? '');
	Object.defineProperties(auth, {
		accessToken: { get: () => parent.data?.access_token ?? '' },
		expired: { get: () => parent.expired === true }
	});
	auth.refreshAccessToken = async () => {
		await parent.refreshAccessToken?.();
	};
	return auth;
}

/** The OAuth sign-in this browser kept for `hassUrl`, if any. */
async function storedSignIn(hassUrl: string): Promise<Auth | undefined> {
	const tokens = await tokenStorage.loadTokens();
	if (!tokens?.refresh_token || !tokens.clientId || tokens.hassUrl !== hassUrl) return;
	return new Auth(tokens, tokenStorage.saveTokens);
}

// bumped whenever the socket behind the connection changes (connect, drop,
// stop), so an answer that belongs to an earlier socket can be told apart
let socketGeneration = 0;

/**
 * Opens the subscriptions that report their own outcome. Both end with their
 * socket and are opened again here after every reconnect: the library would
 * otherwise retry them out of sight, where a refusal goes unhandled.
 */
function openSubscriptions(conn: Connection) {
	socketGeneration += 1;
	const generation = socketGeneration;
	const current = () => get(connection) === conn && socketGeneration === generation;
	const failed = (channel: string, error: unknown) => {
		if (!current()) return;
		console.error(`Home Assistant ${channel} subscription failed`, error);
		health.update((state) => (state === 'connected' ? 'degraded' : state));
	};
	automationEvents.set('pending');

	void conn
		.subscribeMessage(
			(message: { variables?: { trigger?: { event?: { data?: unknown } } } }) => {
				if (!current()) return;
				const data = message?.variables?.trigger?.event?.data;
				if (!data || typeof data !== 'object' || Array.isArray(data)) return;
				for (const listener of hearthEventListeners) listener(data as Record<string, unknown>);
				const trigger = (data as { event?: unknown }).event;
				if (typeof trigger !== 'string') return;
				event.set(trigger);
				for (const listener of triggerListeners) listener(trigger);
				if (trigger === 'refresh') requestReload();
			},
			{
				type: 'subscribe_trigger',
				trigger: { platform: 'event', event_type: 'HEARTH' }
			},
			{ resubscribe: false }
		)
		.then(
			() => {
				if (current()) automationEvents.set('live');
			},
			(error) => {
				if ((error as { code?: unknown } | null)?.code !== 'unauthorized') {
					failed('HEARTH events', error);
				} else if (current()) {
					console.info('Home Assistant sends HEARTH events to administrators only');
					automationEvents.set('refused');
				}
			}
		);

	void conn
		.subscribeMessage(
			(data: {
				type: 'added' | 'removed' | 'current' | 'updated';
				notifications: Record<string, PersistentNotification>;
			}) => {
				if (!current()) return;
				if (data?.type === 'current') {
					persistentNotifications.set(data?.notifications);
				} else if (data?.type === 'added' || data?.type === 'updated') {
					persistentNotifications.update((notifications) => ({
						...notifications,
						...data?.notifications
					}));
				} else if (data?.type === 'removed') {
					persistentNotifications.update((notifications) => {
						for (const id of Object.keys(data?.notifications)) delete notifications[id];
						return { ...notifications };
					});
				}
			},
			{ type: 'persistent_notification/subscribe' },
			{ resubscribe: false }
		)
		.catch((error) => failed('persistent notifications', error));
}

/** Settles like `promise`, or rejects with ERR_CONNECTION_LOST once `ms` have passed. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(ERR_CONNECTION_LOST), ms);
		promise.then(resolve, reject).finally(() => clearTimeout(timer));
	});
}

const CONNECT_TIMEOUT_MS = 10_000;
const SIGN_IN_TIMEOUT_MS = 20_000;

/**
 * Opens a signed-in socket, in place of the library's createSocket. That one
 * waits forever for an answer to the sign-in, learns of a refusal only once the
 * socket has finished closing, which a broken network can hold up, and hands
 * over its socket even if the connection was closed in the meantime. Each of
 * those could leave a screen disconnected for good or with two connections.
 */
async function openSocket(
	{ auth }: ConnectionOptions,
	isCurrent: () => boolean
): Promise<HaWebSocket> {
	if (!auth) throw ERR_HASS_HOST_REQUIRED;
	if (auth.expired) await within(auth.refreshAccessToken(), SIGN_IN_TIMEOUT_MS);
	if (!isCurrent()) throw ERR_CONNECTION_LOST;

	return new Promise((resolve, reject) => {
		const socket = new WebSocket(auth.wsUrl) as HaWebSocket;
		const release = () => {
			clearTimeout(timer);
			socket.removeEventListener('open', handleOpen);
			socket.removeEventListener('message', handleMessage);
			socket.removeEventListener('close', handleClose);
		};
		const fail = (error: unknown) => {
			release();
			socket.close();
			reject(error);
		};
		const handleClose = () => fail(ERR_CANNOT_CONNECT);
		const handleOpen = () => {
			// replaced while connecting, or expired since: the next attempt renews the token
			if (!isCurrent() || auth.expired) {
				fail(ERR_CONNECTION_LOST);
				return;
			}
			clearTimeout(timer);
			timer = setTimeout(handleClose, SIGN_IN_TIMEOUT_MS);
			socket.send(JSON.stringify({ type: 'auth', access_token: auth.accessToken }));
		};
		const handleMessage = (event: MessageEvent) => {
			const message = JSON.parse(event.data);
			if (message.type === MSG_TYPE_AUTH_INVALID) fail(ERR_INVALID_AUTH);
			if (message.type !== MSG_TYPE_AUTH_OK) return;
			if (!isCurrent()) {
				fail(ERR_CONNECTION_LOST);
				return;
			}
			release();
			socket.haVersion = message.ha_version;
			// the library reserves id 1 for this and reads the grouped messages it allows
			socket.send(
				JSON.stringify({ type: 'supported_features', id: 1, features: { coalesce_messages: 1 } })
			);
			resolve(socket);
		};
		let timer = setTimeout(handleClose, CONNECT_TIMEOUT_MS);
		socket.addEventListener('open', handleOpen);
		socket.addEventListener('message', handleMessage);
		socket.addEventListener('close', handleClose);
	});
}

const PING_INTERVAL_MS = 30_000;
const PING_TIMEOUT_MS = 10_000;
let stopWatching: (() => void) | undefined;

/**
 * Replaces the socket when Home Assistant stops answering. A socket whose
 * network went away without closing it still counts as open in the browser, so
 * neither the library nor the connection banner would notice.
 */
function watchSocket(conn: Connection) {
	stopWatching?.();
	let checking = false;
	const check = async () => {
		if (checking || !conn.connected) return;
		checking = true;
		const generation = socketGeneration;
		try {
			await within(conn.ping(), PING_TIMEOUT_MS);
		} catch {
			if (get(connection) === conn && socketGeneration === generation) {
				console.warn('Home Assistant stopped answering, reconnecting');
				conn.reconnect(true);
			}
		} finally {
			checking = false;
		}
	};
	const handleVisibility = () => {
		if (document.visibilityState === 'visible') void check();
	};
	const timer = setInterval(check, PING_INTERVAL_MS);
	window.addEventListener('online', check);
	document.addEventListener('visibilitychange', handleVisibility);
	stopWatching = () => {
		clearInterval(timer);
		window.removeEventListener('online', check);
		document.removeEventListener('visibilitychange', handleVisibility);
		stopWatching = undefined;
	};
}

const LEAVE_TIMEOUT_MS = 60_000;

const RETRY_MS = 3000;
/*
 * Waits after each refused sign-in in a row. Home Assistant can ban an address
 * after a few refusals, so only the first ones, which someone may be watching,
 * are followed up quickly.
 */
const REFUSED_RETRY_MS = [RETRY_MS, RETRY_MS, 30_000, 60_000, 120_000, 300_000];
/** Where a connection that had worked starts in REFUSED_RETRY_MS: past the quick ones. */
const REFUSED_WHILE_RUNNING = 3;
/*
 * Refusals in a row before a saved sign-in is given up for a new one: soon while
 * the page starts, when someone may be waiting for the sign-in page, and after
 * several minutes on a dashboard that was running.
 */
const FORGET_SIGN_IN_AFTER = { starting: 3, running: 7 };
let retryTimer: ReturnType<typeof setTimeout> | undefined;

function refusedDelay(refusals: number) {
	return REFUSED_RETRY_MS[Math.min(refusals, REFUSED_RETRY_MS.length) - 1];
}

export async function authentication(
	configuration: Configuration,
	/** False once a newer startConnection took over; the result is then discarded. */
	isCurrent: () => boolean = () => true,
	/** Whether a refusal drops the saved sign-in, so that the next attempt asks for a new one. */
	forgetSignIn = true
) {
	if (!configuration?.hassUrl) {
		health.set('lost');
		throw new Error('Home Assistant URL is not configured');
	}

	let auth: Auth | undefined;
	let own: Auth | undefined;

	try {
		const hassUrl = new URL(configuration.hassUrl, location.origin).href.replace(/\/$/, '');
		const parent = await parentHassAuth();
		if (configuration?.token) {
			auth = createLongLivedTokenAuth(hassUrl, configuration.token);
			own = parent ? followParentAuth(hassUrl, parent) : await storedSignIn(hassUrl);
		} else if (parent) {
			auth = followParentAuth(hassUrl, parent);
		} else if (navigator.userAgent.includes('Home Assistant')) {
			tokenNeeded.set(true);
			health.set('lost');
			// not a successful authentication: callers must keep retrying until
			// the configuration supplies a long-lived token
			throw new Error('A long-lived access token is required in the companion app');
		} else if (window.parent !== window) {
			// HA app iframe without a parent session yet. Retry until the
			// panel session is ready. OAuth in this frame is rejected with
			// Invalid redirect URI.
			health.set('lost');
			throw new Error(PANEL_AUTH_PENDING);
		} else {
			// Ingress serves this app under /api/hassio_ingress/<token>/.
			// Pass that path as redirect_uri so the callback returns to this
			// app. Strip the query string; the library appends auth_callback
			// itself, and Ingress does not reliably round-trip extra search params.
			const isIngress = location.pathname.includes('/api/hassio_ingress/');
			const redirectUrl = isIngress ? `${location.origin}${location.pathname}` : undefined;
			const exchangesCode = new URLSearchParams(location.search).has('auth_callback');
			const signedIn = exchangesCode || (await storedSignIn(hassUrl));
			// without a sign-in, getAuth leaves for the sign-in page
			if (!signedIn && reloadsHeld()) throw new Error(SIGN_IN_POSTPONED);
			const signIn = getAuth({
				...tokenStorage,
				hassUrl,
				limitHassInstance: true,
				...(redirectUrl && { redirectUrl })
			});
			// it never settles when it leaves. The page gets time to load, but the
			// user may also cancel leaving.
			auth = await within(signIn, signedIn ? SIGN_IN_TIMEOUT_MS : LEAVE_TIMEOUT_MS);
			clearAuthCallback();
		}

		const conn = await createConnection({
			auth,
			createSocket: (options) => openSocket(options, isCurrent)
		});
		if (!isCurrent()) {
			// a newer configuration is connecting; this socket must not become the app's
			conn.close();
			return;
		}
		tokenNeeded.set(false);
		connectionError.set(undefined);
		failedAttempts.set(0);
		session = own;
		connection.set(conn);

		// the lib fires "ready" inside the Connection constructor, before any
		// listener can be attached, so the initial connect is marked by hand
		health.set('connected');

		// these three keep themselves alive across reconnects inside the library
		subscribeEntities(conn, (hassEntities) => {
			if (get(connection) === conn) states.set(hassEntities);
		});
		subscribeConfig(conn, (hassConfig) => {
			if (get(connection) === conn) config.set(hassConfig);
		});
		subscribeServices(conn, (hassServices) => {
			if (get(connection) === conn) services.set(hassServices);
		});

		conn.addEventListener('ready', () => {
			console.debug('connected.');
			if (get(connection) !== conn) return;
			health.set('connected');
			openSubscriptions(conn);
		});
		conn.addEventListener('disconnected', () => {
			console.debug('connecting...');
			if (get(connection) !== conn) return;
			health.set('lost');
			socketGeneration += 1;
			automationEvents.set('pending');
		});
		conn.addEventListener('reconnect-error', () => {
			console.error('ERR_INVALID_AUTH.');
			if (get(connection) !== conn) return;
			health.set('lost');
			// the library never tries again after a refused sign-in
			clearTimeout(retryTimer);
			retryTimer = setTimeout(
				() => runConnection(configuration, REFUSED_WHILE_RUNNING),
				refusedDelay(REFUSED_WHILE_RUNNING)
			);
		});

		watchSocket(conn);
		openSubscriptions(conn);
	} catch (error) {
		if (!isCurrent()) return;
		if (error === ERR_INVALID_AUTH && configuration.token) tokenNeeded.set(true);
		handleError(error, forgetSignIn);
	}
}

function clearAuthCallback() {
	const url = new URL(location.href);
	if (!url.searchParams.has('auth_callback')) return;
	for (const key of ['auth_callback', 'code', 'state']) url.searchParams.delete(key);
	history.replaceState(history.state, '', url.pathname + url.search + url.hash);
}

function errorCode(error: unknown): ConnectionError {
	switch (error) {
		case ERR_CANNOT_CONNECT:
		case ERR_CONNECTION_LOST:
			return 'cannot_connect';
		case ERR_INVALID_HTTPS_TO_HTTP:
			return 'https_to_http';
		case ERR_INVALID_AUTH:
		case ERR_INVALID_AUTH_CALLBACK:
			return 'invalid_auth';
		default:
			return error instanceof Error && error.message === PANEL_AUTH_PENDING
				? 'panel_auth'
				: 'unknown';
	}
}

function handleError(error: unknown, forgetSignIn: boolean) {
	connectionError.set(errorCode(error));
	switch (error) {
		case ERR_INVALID_AUTH:
			console.error('ERR_INVALID_AUTH');
			if (forgetSignIn) tokenStorage.clearTokens();
			clearAuthCallback();
			break;
		case ERR_INVALID_AUTH_CALLBACK:
			// raised by getAuth() when the auth callback state (client id /
			// hass url) doesn't match, clear the stale tokens and query
			// string so the next retry restarts the auth flow cleanly
			console.error('ERR_INVALID_AUTH_CALLBACK');
			tokenStorage.clearTokens();
			clearAuthCallback();
			break;
		case ERR_CANNOT_CONNECT:
			console.error('ERR_CANNOT_CONNECT');
			break;
		case ERR_CONNECTION_LOST:
			console.error('ERR_CONNECTION_LOST');
			break;
		case ERR_HASS_HOST_REQUIRED:
			console.error('ERR_HASS_HOST_REQUIRED');
			break;
		case ERR_INVALID_HTTPS_TO_HTTP:
			console.error('ERR_INVALID_HTTPS_TO_HTTP');
			break;
		default:
			if (
				error instanceof Error &&
				[PANEL_AUTH_PENDING, SIGN_IN_POSTPONED].includes(error.message)
			) {
				break;
			}
			console.error(error);
	}
	throw error;
}

// bumped by every start, so an attempt from a superseded run cannot stop the
// retry loop of the run that replaced it
let currentRun = 0;

/**
 * Authenticates and keeps retrying until it succeeds. Calling it again (after
 * the token changed, say) starts over. Success ends it: from then on the
 * library reconnects, and only a refused sign-in starts it again.
 */
export function startConnection(configuration: Configuration) {
	runConnection(configuration, 0);
	return stopConnection;
}

/** `refusals` is above 0 when a connection that had worked is being brought back. */
function runConnection(configuration: Configuration, refusals: number) {
	const running = refusals > 0;
	const signer = session ?? get(connection)?.options?.auth;
	stopConnection();
	connectionError.set(undefined);
	failedAttempts.set(0);
	// saves still need signing while the connection is being brought back
	if (running) session = signer;
	// a dashboard that is up keeps its banner: what it shows is old
	if (get(states)) health.set('lost');
	const run = ++currentRun;
	const isCurrent = () => run === currentRun;
	const usesSavedSignIn = !configuration?.token && window.parent === window;
	const forgetAfter = running ? FORGET_SIGN_IN_AFTER.running : FORGET_SIGN_IN_AFTER.starting;
	let refusedInARow = refusals;
	const attempt = async () => {
		// an open editor needs the sign-in to save, should the refusals pass after all
		const forgetSignIn = usesSavedSignIn && !reloadsHeld() && refusedInARow + 1 >= forgetAfter;
		try {
			await authentication(configuration, isCurrent, forgetSignIn);
		} catch (error) {
			if (!isCurrent()) return;
			failedAttempts.update((count) => count + 1);
			let delay = RETRY_MS;
			if (error === ERR_INVALID_AUTH) {
				refusals += 1;
				refusedInARow += 1;
				// with the saved sign-in gone, the next attempt opens the sign-in page
				delay = forgetSignIn ? 0 : refusedDelay(refusals);
			} else {
				refusedInARow = 0;
			}
			retryTimer = setTimeout(attempt, delay);
		}
	};
	void attempt();
}

export function stopConnection() {
	clearTimeout(retryTimer);
	retryTimer = undefined;
	stopWatching?.();
	// an attempt still awaiting createConnection sees a stale run and discards its socket
	currentRun += 1;
	const previous = get(connection);
	session = undefined;
	connection.set(undefined);
	previous?.close();
	health.set('booting');
	socketGeneration += 1;
	automationEvents.set('pending');
}

/** The live connection, or undefined while booting. */
export function currentConnection(): Connection | undefined {
	return get(connection);
}
