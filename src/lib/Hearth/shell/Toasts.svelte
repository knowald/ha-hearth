<script lang="ts">
	import { ICON } from '../iconSizes';
	import { fade } from 'svelte/transition';
	import { motion } from '$lib/core/app/motion';
	import { MOTION } from '$lib/core/theme';
	import { health } from '$lib/core/ha/connection';
	import { commandFailure, dismissCommandFailure } from '$lib/core/ha/commands';
	import { lang, fill } from '$lib/core/i18n';
	import { reloadWhenReachable } from '$lib/core/app/reload';
	import {
		configurationLoadError,
		copyState,
		editor,
		hearthEditMode,
		hearthLoadError,
		hearthLoadErrorKind,
		partLoadFailed,
		saveFailure,
		saveState,
		acceptUndoOffer,
		pauseUndoOffer,
		resumeUndoOffer,
		undoOffer,
		type HearthErrorKind
	} from '../store';
	import Icon from '../Icon.svelte';

	/** How far the current fill-screen page overflows while editing, in px. */
	let { overflowBy = 0 }: { overflowBy?: number } = $props();

	type ConnectionIssue = 'lost' | 'degraded';

	// 'booting' is covered by the boot splash; 'degraded' keeps the socket
	// open with some subscription stale, which is not a lost connection
	let connectionIssue = $derived<ConnectionIssue | null>(
		$health === 'lost' || $health === 'degraded' ? $health : null
	);

	// only surface a connection issue once it has lasted 2s, so brief
	// websocket blips (reload, sleep/wake) don't flash the banner
	let shownIssue = $state<ConnectionIssue | null>(null);

	$effect(() => {
		const issue = connectionIssue;
		if (!issue) {
			shownIssue = null;
			return;
		}
		const timer = setTimeout(() => (shownIssue = issue), 2000);
		return () => clearTimeout(timer);
	});

	let checking = $state(false);
	let unreachable = $state(false);

	async function reload() {
		if (checking) return;
		checking = true;
		unreachable = false;
		try {
			unreachable = !(await reloadWhenReachable());
		} finally {
			checking = false;
		}
	}

	$effect(() => {
		if (!unreachable) return;
		const timer = setTimeout(() => (unreachable = false), 8000);
		return () => clearTimeout(timer);
	});

	// a beat late for the same reason as undoAnnouncement: a second failed try
	// may follow the first within milliseconds
	let unreachableAnnouncement = $state('');
	$effect(() => {
		unreachableAnnouncement = '';
		if (!unreachable) return;
		const text = $lang('hearth_server_unreachable');
		const timer = setTimeout(() => (unreachableAnnouncement = text), 100);
		return () => clearTimeout(timer);
	});

	const hearthErrorCopy: Record<HearthErrorKind, [string, string]> = {
		unreadable: ['hearth_config_unreadable', 'hearth_config_unreadable_hint'],
		version: ['hearth_config_version_unsupported', 'hearth_config_version_hint'],
		invalid: ['hearth_config_invalid', 'hearth_config_invalid_hint']
	};
	let hearthErrorTitle = $derived(hearthErrorCopy[$hearthLoadErrorKind ?? 'invalid']);

	/*
	 * A second removal with the same message would leave the status line's
	 * text unchanged, and so unannounced. Each offer clears the line first
	 * and writes its text a beat later, which reads as a change.
	 */
	let undoAnnouncement = $state('');
	$effect(() => {
		const offer = $undoOffer;
		undoAnnouncement = '';
		if (!offer) return;
		const text = fill($lang('hearth_undo_available'), { message: offer.message });
		const timer = setTimeout(() => (undoAnnouncement = text), 100);
		return () => clearTimeout(timer);
	});

	// a live region only announces changes to content it already held, so the
	// status line stays mounted and the toasts below are its visual copies
	let announcement = $derived(
		[
			shownIssue &&
				$lang(shownIssue === 'lost' ? 'hearth_connection_lost' : 'hearth_connection_degraded'),
			unreachableAnnouncement,
			$saveState === 'saved' && $lang('saved'),
			$copyState === 'copied' && $lang('copied'),
			undoAnnouncement
		]
			.filter(Boolean)
			.join('. ')
	);
</script>

{#snippet reloadButton()}
	<!-- aria-disabled keeps the focus that disabled would drop -->
	<button type="button" class="load-error-action" aria-disabled={checking} onclick={reload}>
		{$lang('hearth_reload')}
	</button>
{/snippet}

<div class="announcer" role="status">{announcement}</div>

{#if shownIssue}
	<div
		class="connection-toast"
		class:degraded={shownIssue === 'degraded'}
		transition:fade={{ duration: $motion ? MOTION.slow : 0 }}
	>
		<Icon name={shownIssue === 'lost' ? 'cloud_off' : 'sync_problem'} size={ICON.control} />
		<span aria-hidden="true">
			{#if unreachable}
				{$lang('hearth_server_unreachable')}
			{:else}
				{$lang(shownIssue === 'lost' ? 'hearth_connection_lost' : 'hearth_connection_degraded')}
			{/if}
		</span>
		<!-- a reload would drop the unsaved layout -->
		{#if !$hearthEditMode}
			{@render reloadButton()}
		{/if}
	</div>
{/if}
{#snippet unreachableNote()}
	{#if unreachable}
		<span aria-hidden="true">{$lang('hearth_server_unreachable')}</span>
	{/if}
{/snippet}
{#if $hearthLoadError || $configurationLoadError || $partLoadFailed}
	<div class="load-errors">
		{#if $configurationLoadError}
			<div class="load-error" role="alert">
				<Icon name="error" size={ICON.control} />
				<div class="load-error-copy">
					<strong>{$lang('hearth_settings_file_unreadable')}</strong>
					<span>{$lang('hearth_settings_file_unreadable_hint')}</span>
					<span class="detail">{$configurationLoadError}</span>
					{@render unreachableNote()}
				</div>
				{@render reloadButton()}
			</div>
		{/if}
		{#if $partLoadFailed}
			<div class="load-error" role="alert">
				<Icon name="error" size={ICON.control} />
				<div class="load-error-copy">
					<strong>{$lang('hearth_could_not_load_component')}</strong>
					{@render unreachableNote()}
				</div>
				{@render reloadButton()}
			</div>
		{/if}
		{#if $hearthLoadError}
			<div class="load-error" role="alert">
				<Icon name="error" size={ICON.control} />
				<div class="load-error-copy">
					<strong>{$lang(hearthErrorTitle[0])}</strong>
					<span>{$lang(hearthErrorTitle[1])}</span>
					<span>{$lang('hearth_editing_is_disabled_to_protect_the')}</span>
					<span class="detail">{$hearthLoadError}</span>
					{@render unreachableNote()}
				</div>
				{@render reloadButton()}
			</div>
		{/if}
	</div>
{/if}
{#if $saveState === 'saved'}
	<div
		class="save-toast"
		aria-hidden="true"
		transition:fade={{ duration: $motion ? MOTION.slow : 0 }}
	>
		<Icon name="check_circle" size={ICON.control} />
		{$lang('saved')}
	</div>
{/if}
{#if $copyState !== 'idle'}
	<div
		class="save-toast"
		class:failed={$copyState === 'failed'}
		class:editing={$hearthEditMode}
		role={$copyState === 'failed' ? 'alert' : undefined}
		aria-hidden={$copyState === 'failed' ? undefined : 'true'}
		transition:fade={{ duration: $motion ? MOTION.slow : 0 }}
	>
		<Icon name={$copyState === 'failed' ? 'error' : 'content_copy'} size={ICON.control} />
		{$lang($copyState === 'failed' ? 'hearth_copy_failed' : 'copied')}
	</div>
{/if}
{#if $undoOffer}
	<!-- the status line above announces the message; the toast adds the way back -->
	<div
		class="save-toast undo-toast editing"
		class:raised={$copyState !== 'idle'}
		role="group"
		aria-label={$undoOffer.message}
		transition:fade={{ duration: $motion ? MOTION.slow : 0 }}
		onpointerenter={pauseUndoOffer}
		onpointerleave={resumeUndoOffer}
		onfocusin={pauseUndoOffer}
		onfocusout={resumeUndoOffer}
	>
		<Icon name="delete" size={ICON.control} />
		<span aria-hidden="true">{$undoOffer.message}</span>
		<button type="button" class="toast-action" onclick={acceptUndoOffer}>{$lang('undo')}</button>
	</div>
{/if}
<!-- an open sheet covers the edit bar, which otherwise carries this state and its actions -->
{#if $hearthEditMode && $editor && ($saveState === 'conflict' || $saveState === 'error')}
	<div class="save-alert" role="alert" transition:fade={{ duration: $motion ? MOTION.slow : 0 }}>
		<Icon name="error" size={ICON.control} />
		<div>
			{#if $saveState === 'conflict'}
				<strong>{$lang('hearth_config_changed')}</strong>
				<span>{$lang('hearth_save_close_sheet_hint')}</span>
			{:else}
				<strong>{$lang('hearth_save_failed')}</strong>
				{#if $saveFailure}<span>{$saveFailure}</span>{/if}
			{/if}
		</div>
	</div>
{/if}
{#if $commandFailure}
	<div
		class="command-error"
		class:editing={$hearthEditMode}
		role="alert"
		transition:fade={{ duration: $motion ? MOTION.slow : 0 }}
	>
		<Icon name="error" size={ICON.control} />
		<div>
			<strong>{$lang('hearth_command_failed')}</strong>
			<span>
				{#if $commandFailure.entityId}{$commandFailure.entityId}:
				{/if}{$commandFailure.detail}
			</span>
		</div>
		<button
			type="button"
			class="toast-dismiss"
			aria-label={$lang('hearth_close')}
			onclick={dismissCommandFailure}
		>
			<Icon name="close" size={ICON.control} />
		</button>
	</div>
{/if}
{#if overflowBy > 0}
	<div class="overflow-toast" transition:fade={{ duration: $motion ? MOTION.slow : 0 }}>
		<Icon name="unfold_less" size={ICON.control} />
		{fill($lang('hearth_page_overflows_by'), { size: overflowBy })}
	</div>
{/if}

<style>
	.announcer {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}

	.connection-toast {
		position: absolute;
		top: calc(18px + var(--h-pad-y));
		left: 50%;
		transform: translateX(-50%);
		z-index: var(--h-layer-alert);
		display: flex;
		align-items: center;
		gap: 10px;
		width: max-content;
		max-width: calc(100 * var(--h-vw) - 32px);
		padding: 10px 10px 10px 16px;
		border-radius: var(--h-radius-md);
		background: linear-gradient(180deg, var(--h-sheet-0), var(--h-sheet-1));
		border: 1px solid rgb(var(--h-accent-rgb) / calc(0.18 * var(--h-accent-scale)));
		color: var(--h-bad-text);
		font-size: var(--h-type-body);
		font-weight: 600;
		box-shadow: var(--h-shadow-toast);
	}

	.connection-toast.degraded {
		color: var(--h-text-3);
		font-weight: 500;
	}

	.load-errors {
		position: absolute;
		top: calc(18px + var(--h-pad-y));
		left: 50%;
		transform: translateX(-50%);
		z-index: calc(var(--h-layer-toast) + 2);
		display: flex;
		flex-direction: column;
		gap: 10px;
		width: min(620px, calc(100 * var(--h-vw) - 32px));
	}

	.load-error {
		display: flex;
		align-items: flex-start;
		gap: 10px;
		padding: 14px 16px;
		border-radius: var(--h-radius-md);
		background: linear-gradient(180deg, var(--h-sheet-0), var(--h-sheet-1));
		border: 1px solid rgb(var(--h-bad-rgb) / calc(0.5 * var(--h-accent-scale)));
		color: var(--h-bad-text);
		box-shadow: var(--h-shadow-toast);
	}

	.load-error-copy {
		display: flex;
		flex: 1;
		flex-direction: column;
		gap: 2px;
		min-width: 0;
	}

	.load-error strong {
		font-size: var(--h-type-body);
	}

	.load-error span {
		font-size: var(--h-type-small);
		overflow-wrap: anywhere;
	}

	.load-error .detail {
		margin-top: 4px;
		font-family: var(--h-font-mono);
		color: var(--h-text-5);
	}

	.load-error-action {
		flex: none;
		padding: 8px 14px;
		border-radius: var(--h-radius-xs);
		border: 1px solid rgb(var(--h-line-rgb) / calc(0.08 * var(--h-line-scale)));
		background: rgb(var(--h-surface-rgb) / calc(0.06 * var(--h-fill-scale)));
		color: var(--h-text-2);
		font-family: inherit;
		font-size: var(--h-type-secondary);
		font-weight: 600;
		cursor: pointer;
	}

	/* the interface scale must not shrink it under a finger */
	@media (pointer: coarse) {
		.load-error-action {
			min-height: var(--h-touch-target);
		}
	}

	.load-error-action[aria-disabled='true'] {
		opacity: 0.5;
		cursor: default;
	}

	.save-toast {
		position: absolute;
		bottom: calc(40px + var(--h-pad-y));
		left: 50%;
		transform: translateX(-50%);
		z-index: var(--h-layer-toast);
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 10px 16px;
		border-radius: var(--h-radius-md);
		background: linear-gradient(180deg, var(--h-sheet-0), var(--h-sheet-1));
		border: 1px solid rgb(var(--h-accent-rgb) / calc(0.18 * var(--h-accent-scale)));
		color: var(--h-good-text);
		font-size: var(--h-type-body);
		font-weight: 600;
		box-shadow: var(--h-shadow-toast);
	}

	.save-toast.failed {
		color: var(--h-bad-text);
	}

	.undo-toast {
		color: var(--h-text-2);
	}

	/* the Copied toast takes the same spot; this one steps up over it */
	.save-toast.undo-toast.raised {
		margin-bottom: 56px; /* literal ok: one toast height plus a gap */
	}

	.toast-action {
		padding: 6px 12px;
		border-radius: var(--h-radius-xs);
		border: 1px solid rgb(var(--h-accent-rgb) / calc(0.35 * var(--h-accent-scale)));
		background: none;
		color: var(--h-accent-text);
		font: inherit;
		font-weight: 600;
		cursor: pointer;
	}

	.save-alert {
		position: absolute;
		top: calc(18px + var(--h-pad-y));
		left: 50%;
		transform: translateX(-50%);
		z-index: var(--h-layer-alert);
		display: flex;
		align-items: flex-start;
		gap: 10px;
		width: min(560px, calc(100 * var(--h-vw) - 32px));
		padding: 12px;
		border-radius: var(--h-radius-md);
		background: linear-gradient(180deg, var(--h-sheet-0), var(--h-sheet-1));
		border: 1px solid rgb(var(--h-bad-rgb) / calc(0.55 * var(--h-accent-scale)));
		color: var(--h-bad-text);
		box-shadow: var(--h-shadow-toast);
	}

	.save-alert > div {
		display: flex;
		flex: 1;
		min-width: 0;
		flex-direction: column;
		gap: 2px;
	}

	.save-alert strong {
		font-size: var(--h-type-body);
	}

	.save-alert span {
		font-size: var(--h-type-small);
		overflow-wrap: anywhere;
	}

	.command-error {
		position: absolute;
		bottom: calc(40px + var(--h-pad-y));
		left: 50%;
		transform: translateX(-50%);
		z-index: var(--h-layer-alert);
		display: flex;
		align-items: flex-start;
		gap: 10px;
		width: min(560px, calc(100 * var(--h-vw) - 32px));
		padding: 12px 12px;
		border-radius: var(--h-radius-md);
		background: linear-gradient(180deg, var(--h-sheet-0), var(--h-sheet-1));
		border: 1px solid rgb(var(--h-bad-rgb) / calc(0.55 * var(--h-accent-scale)));
		color: var(--h-bad-text);
		box-shadow: var(--h-shadow-toast);
	}

	.command-error > div {
		display: flex;
		flex: 1;
		min-width: 0;
		flex-direction: column;
		gap: 2px;
	}

	.command-error strong {
		font-size: var(--h-type-body);
	}

	.command-error span {
		font-size: var(--h-type-small);
		overflow-wrap: anywhere;
	}

	.toast-dismiss {
		display: inline-flex;
		padding: 4px;
		border: 0;
		background: none;
		color: inherit;
		cursor: pointer;
	}

	.overflow-toast {
		position: absolute;
		top: calc(18px + var(--h-pad-y));
		left: 50%;
		transform: translateX(-50%);
		z-index: var(--h-layer-toast);
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 10px 16px;
		border-radius: var(--h-radius-md);
		background: linear-gradient(180deg, var(--h-sheet-0), var(--h-sheet-1));
		border: 1px solid rgb(var(--h-accent-rgb) / calc(0.18 * var(--h-accent-scale)));
		color: var(--h-accent-text);
		font-size: var(--h-type-body);
		font-weight: 600;
		box-shadow: var(--h-shadow-toast);
	}
	/* the edit bar sits along the bottom while editing; the toast moves above
	   it, by the height the bar publishes since it wraps on a phone */
	.save-toast.editing,
	.command-error.editing {
		bottom: calc(
			18px + var(--h-pad-y) + var(--h-edit-bar-height, 60px) + 16px
		); /* literal ok: fallback until the bar is measured */
	}

	/* see breakpoints.ts */
	@media (max-width: 900px) {
		/* the page switcher is pinned to the top of a folded layout while
		   editing and carries the status bar inset; the top toasts sit under
		   both, which also clears the phone header otherwise */
		.connection-toast,
		.load-errors,
		.save-alert,
		.overflow-toast {
			top: calc(72px + var(--h-safe-top)); /* literal ok: page switcher height plus margin */
		}

		/* outside edit mode the bottom bar floats there instead */
		.save-toast,
		.command-error {
			bottom: calc(
				12px + var(--h-pad-y) + var(--h-safe-bottom) + 64px + 16px
			); /* literal ok: the bottom bar's offset and height plus a gap */
		}

		/* the folded edit bar hugs the bottom edge above the home indicator */
		.save-toast.editing,
		.command-error.editing {
			bottom: calc(
				8px + var(--h-safe-bottom) + var(--h-edit-bar-height, 60px) + 16px
			); /* literal ok: fallback until the bar is measured */
		}
	}
</style>
