import { AudioBlockedError, audioEngine, needsWorklet } from '@/lib/audioEngine'
import {
	APPLY_EVENT,
	CONNECT_EVENT,
	PLAYING_EVENT,
	STATUS_EVENT,
	parseApplyMessage,
	type ApplyMessage,
	type AudioStatus,
	type PlayingMessage,
	type StatusMessage,
} from '@/lib/messaging'
import { NO_OP, isNoOp } from '@/lib/settings'

/**
 * Runs in the page's MAIN world. Owns the Web
 * Audio graph, which cannot live in the content-script sandbox: Firefox throws
 * `DataCloneError` when an `AudioWorkletNode` serializes a sandbox-created
 * `processorOptions` object into the page-realm worklet.
 *
 * The content script can't reach the page realm directly either, so it forwards
 * the resolved pitch and tempo here as `APPLY_EVENT`s on the channel element
 * and hears back via `STATUS_EVENT`s on the same element.
 * The payload is a JSON string: primitives cross the content/page membrane
 * without `cloneInto`.
 */
/**
 * Page-realm slot for the instance that owns the audio graph: a function that
 * adopts another content script's channel.
 */
export const INSTANCE_KEY = Symbol.for('modulate.injected')

type Adopt = (channel: EventTarget) => void

export default defineUnlistedScript(() => {
	if (import.meta.env.BROWSER === 'safari') {
		// Safari runs this file at document_start via the manifest. The isolated
		// script offers a temporary DOM channel once its own listeners are ready.
		document.addEventListener(
			CONNECT_EVENT,
			(event) => {
				if (event.defaultPrevented || !(event.target instanceof HTMLScriptElement)) return
				start(event.target)
				event.preventDefault()
			},
			true,
		)
		return
	}

	// On Chrome and Firefox, the <script> that loaded us is the channel.
	const channel = document.currentScript
	if (!(channel instanceof HTMLScriptElement)) {
		console.error('[modulate] loaded without a <script> element; cannot reach the extension')
		return
	}
	const scriptUrl = channel.src
	if (!/^(chrome|moz)-extension:\/\//.test(scriptUrl)) {
		console.error('[modulate] not loaded from the extension; cannot find the audio worklet')
		return
	}
	start(channel, new URL('signalsmith-processor.js', scriptUrl).href)
})

function start(channel: HTMLScriptElement, processorUrl?: string): void {
	// Firefox re-runs content scripts in open tabs when the extension updates, and
	// the new content script injects this file again. The first instance owns the
	// captured <video> — a second could never capture it, and would open and close a
	// context on every trigger trying — so later copies hand their channel to it and
	// stand down (the old content script stood its engine down on invalidation, and
	// the new one's messages then reach the engine that owns the element).
	const page = window as Window & { [INSTANCE_KEY]?: Adopt }
	const running = page[INSTANCE_KEY]
	if (typeof running === 'function') {
		running(channel)
		return
	}

	/** The <video> of the player in use, or null before it mounts. */
	function playerVideo(): HTMLVideoElement | null {
		// Shorts play in a player of their own, and once both have been visited both
		// stay in the page: the URL says which one is in use. The main player also
		// plays the miniplayer, over the feed.
		const player = location.pathname.startsWith('/shorts/') ? '#shorts-player' : '#movie_player'
		return document.querySelector<HTMLVideoElement>(`${player} video`)
	}

	/** What a page without a player we know plays, once the wait for one ran out. */
	let fallback: HTMLVideoElement | null = null
	/** That wait ran out: the player still counts when it mounts later. */
	let playerMissing = false

	/** Find the media element to drive. */
	function findVideo(): HTMLVideoElement | null {
		return playerVideo() ?? (fallback?.isConnected ? fallback : null)
	}

	/**
	 * Resolve once the player's <video> exists. Any other one is taken only after the
	 * timeout: feed previews use the player's markup too, and a capture can't be undone.
	 */
	function waitForVideo(timeoutMs = 10_000): Promise<HTMLVideoElement | null> {
		return new Promise((resolve) => {
			// Cleared on the observer path: this watches the whole document with
			// `subtree: true` on one of the most mutation-heavy pages on the web, and
			// apply() can be in flight from several triggers at once.
			let timer: ReturnType<typeof setTimeout>
			const observer = new MutationObserver(() => {
				const el = findVideo()
				if (el) {
					observer.disconnect()
					clearTimeout(timer)
					resolve(el)
				}
			})
			observer.observe(document.documentElement, { childList: true, subtree: true })
			timer = setTimeout(() => {
				observer.disconnect()
				playerMissing = true
				fallback =
					document.querySelector<HTMLVideoElement>('video.html5-main-video') ??
					document.querySelector<HTMLVideoElement>('video')
				resolve(findVideo())
			}, timeoutMs)
		})
	}

	// Latest effective settings from the content script: the one desired state.
	// Every trigger — a new message, a media-event replay, the first-gesture retry
	// — asks for THIS to be applied, never for a message captured earlier. So a
	// reset that lands while an older change is still waiting (for a gesture, for
	// the <video>, for the graph build) cannot be overtaken by that older change.
	let lastMsg: ApplyMessage | null = null
	let gestureHooked = false
	// Set when the autoplay policy refused to start audio; cleared by the first
	// gesture in the page. Without it, every trigger while we wait (each message,
	// each media event) would open and close another probe context, and Chrome
	// logs a console warning for each one.
	let blocked = false

	// One worker converges the engine onto `lastMsg`. `dirty` marks that it moved
	// since the worker last read it; the worker loops until it settles.
	let dirty = false
	let draining = false

	/** Ask for `lastMsg` to be (re)applied. Bursts coalesce; the latest always wins. */
	function schedule(): void {
		dirty = true
		if (draining) return
		draining = true
		void drain()
	}

	/**
	 * Every channel adopted so far. Reports go to all of them: the newest content
	 * script is the one listening, and a dead one's element just drops the event.
	 */
	const channels = new Set<EventTarget>()

	/** Tell the content script how the latest apply went (see `AudioStatus`). */
	function report(status: AudioStatus): void {
		const msg: StatusMessage = { source: 'modulate-page', type: 'status', status }
		const detail = JSON.stringify(msg)
		for (const ch of channels) ch.dispatchEvent(new CustomEvent(STATUS_EVENT, { detail }))
	}

	async function drain(): Promise<void> {
		while (dirty) {
			dirty = false
			const msg = lastMsg
			if (!msg) continue
			let status: AudioStatus | null
			try {
				status = await apply(msg)
			} catch (err) {
				console.error('[modulate] audio apply failed', err)
				status = 'error'
			}
			// Superseded (`null`) or overtaken mid-flight: only the latest gets reported.
			if (status && !dirty) report(status)
		}
		// Cleared in the same turn the loop exits, so a `schedule()` can never find
		// `draining` set by a worker that has already stopped reading `dirty`.
		draining = false
	}

	// The <video> we've bound lifecycle listeners to. YouTube reuses one element
	// across most SPA navigations but swaps it for ads/miniplayer; we rebind on swap.
	let tracked: HTMLVideoElement | null = null

	// `loadstart`/`emptied` bracket the player tearing down one clip and starting the
	// next. Re-applying there — not only on the nav event, which fires before the
	// media is ready — closes the window where a fresh clip plays untransposed.
	// `ratechange` is not a load event; it catches YouTube writing the element's
	// playbackRate out from under us, which would strand the worklet compensating
	// for a rate the element no longer has.
	const MEDIA_EVENTS = ['loadstart', 'emptied', 'ratechange'] as const

	function onMediaEvent(event: Event): void {
		const msg = lastMsg
		if (!msg) return
		if (event.type === 'ratechange') {
			const el = event.target as HTMLVideoElement
			// At tempo 1 the element's rate is not ours to hold: `applyLive` has handed
			// it back to the page (pitch preservation on, worklet compensating nothing),
			// so YouTube's speed menu owns it and we must not fight it.
			if (msg.tempo === 1) return
			// Otherwise ignore the ratechange our own tempo apply just triggered — this
			// is also what stops apply → playbackRate → ratechange → apply looping.
			if (el.playbackRate === msg.tempo) return
			// During an ad the rate is the page's: our tempo is off until it ends.
			if (adShowing(el)) return
		}
		schedule()
	}

	/** Bind lifecycle listeners to the current <video>, moving them on element swap. */
	function trackVideo(el: HTMLVideoElement): void {
		watchAds(el)
		if (tracked === el) return
		if (tracked) for (const type of MEDIA_EVENTS) tracked.removeEventListener(type, onMediaEvent)
		tracked = el
		for (const type of MEDIA_EVENTS) el.addEventListener(type, onMediaEvent)
	}

	// Ads play in the same <video> as the video they interrupt, and the settings are
	// the video's, not the ad's. YouTube marks the player while one plays.
	const AD_CLASS = 'ad-showing'

	/** The YouTube player (main or Shorts) around `el`. */
	function playerOf(el: HTMLVideoElement): Element | null {
		return el.closest('.html5-video-player')
	}

	function adShowing(el: HTMLVideoElement): boolean {
		return playerOf(el)?.classList.contains(AD_CLASS) ?? false
	}

	let adPlayer: Element | null = null
	let adObserver: MutationObserver | null = null

	/** Re-apply when an ad starts or ends in `el`'s player. */
	function watchAds(el: HTMLVideoElement): void {
		const player = playerOf(el)
		if (player === adPlayer) return
		adObserver?.disconnect()
		adObserver = null
		adPlayer = player
		if (!player) return
		let was = player.classList.contains(AD_CLASS)
		// Class writes are frequent on the player (hover, controls, buffering): act on
		// the ad flag flipping only.
		adObserver = new MutationObserver(() => {
			const now = player.classList.contains(AD_CLASS)
			if (now === was) return
			was = now
			if (lastMsg) schedule()
		})
		adObserver.observe(player, { attributes: true, attributeFilter: ['class'] })
	}

	/** Re-apply the latest settings once the page sees its first gesture. */
	function hookGesture(): void {
		if (gestureHooked) return
		gestureHooked = true
		const retry = () => {
			gestureHooked = false
			blocked = false
			// Drop both listeners — the first gesture fires one; the sibling would
			// otherwise linger (and re-arming on a later defer would stack them).
			window.removeEventListener('pointerdown', retry, true)
			window.removeEventListener('keydown', retry, true)
			schedule()
		}
		window.addEventListener('pointerdown', retry, { capture: true })
		window.addEventListener('keydown', retry, { capture: true })
	}

	/** Keep the requested speed audible when processing is unavailable. */
	function playNatively(el: HTMLVideoElement, tempo: number): void {
		audioEngine.attach(el)
		audioEngine.apply({ semitones: 0, tempo }, { native: true })
	}

	/**
	 * Resolve to `status` once the bound element can be heard. A captured element
	 * is silent while its context is suspended, bypassed or not. The build only
	 * captures into a running context, but a browser can still suspend one later
	 * (e.g. on some audio-session interruptions).
	 */
	async function ensureAudible(status: AudioStatus): Promise<AudioStatus> {
		if (!audioEngine.captured) return status
		await audioEngine.resume()
		if (audioEngine.running) return status
		console.warn('[modulate] audio context did not resume; click the page to start audio')
		hookGesture()
		return 'waiting-for-gesture'
	}

	/**
	 * Converge the engine onto `msg`. Only ever called by `drain`, one at a time.
	 * After each await it bails if `lastMsg` moved meanwhile (`dirty`): the worker
	 * loops straight on to the newer message, so a stale one is never applied.
	 * Resolves to the outcome, or null when superseded.
	 */
	async function apply(msg: ApplyMessage): Promise<AudioStatus | null> {
		if (isNoOp(msg)) {
			// Lazy capture: leave the <video> untouched until processing is needed.
			// `createMediaElementSource` is irreversible and reroutes ALL audio through
			// Web Audio — capturing for a no-op needlessly exposes normal playback to any
			// graph/worklet fault.
			if (!audioEngine.hasElement) return 'idle'
			// An element is already bound: return it to native playback in place WITHOUT
			// re-resolving it. Leaving a watch page for the feed resolves to a no-op, and
			// `findVideo` off a watch page can legitimately match a hover-preview — which
			// would send `ensureGraph` down its element-swap path, irreversibly capturing
			// the wrong <video> and moving the worklet off the player.
			audioEngine.apply(NO_OP)
			return ensureAudible('applied')
		}

		const needsGraph = needsWorklet(msg.semitones, msg.tempo)

		// With a mounted player, start the context on the gesture handler's stack.
		// WebKit can still refuse autoplay if we yield before asking it to start.
		const el = findVideo() ?? (await waitForVideo())
		if (dirty) return null
		if (!el) {
			// Ten seconds with no <video>. The player's first `loadstart` retries.
			console.warn('[modulate] no <video> found; settings not applied')
			return 'no-video'
		}
		// Bind (or rebind on swap) the lifecycle listeners so a later media reload or
		// YouTube-driven rate reset triggers a replay without waiting for the next nav.
		trackVideo(el)
		// An ad: play it untouched, and capture nothing for it. The worklet is bypassed
		// in place and the rate handed back; the class watcher re-applies when it ends.
		if (adShowing(el)) {
			audioEngine.attach(el)
			audioEngine.apply(NO_OP)
			return ensureAudible('ad')
		}
		// The autoplay policy already refused this page; don't ask again until the
		// page sees a gesture. Once a graph exists, re-applies never ask at all.
		if (needsGraph && !audioEngine.hasGraph && blocked) {
			playNatively(el, msg.tempo)
			return 'waiting-for-gesture'
		}
		if (needsGraph) {
			try {
				if (!processorUrl) {
					// Safari's declared script has no currentScript. The relative import
					// resolves beside this file, and its module knows its own URL.
					const path = './safari-worklet-url.js'
					const { default: url }: { default: string } = await import(/* @vite-ignore */ path)
					processorUrl = url
					if (dirty) return null
				}
				await audioEngine.ensureGraph(el, processorUrl)
			} catch (err) {
				// The first build asks the browser whether audio may start, and captures
				// nothing when it may not. That can't be predicted from here: sticky
				// activation (`navigator.userActivation`) is one way in, but browsers also
				// let trusted sites start audio without it — Chrome's media engagement
				// score, which regular YouTube viewers clear, or a Firefox per-site
				// permission. When the answer is no, wait for a pointerdown/keydown in the
				// page itself: popup clicks and shortcuts happen in another browsing
				// context and grant this document nothing.
				if (!(err instanceof AudioBlockedError)) {
					if (!dirty) playNatively(el, msg.tempo)
					throw err
				}
				blocked = true
				hookGesture()
				if (dirty) return null
				playNatively(el, msg.tempo)
				return 'waiting-for-gesture'
			}
			if (dirty) return null
		} else {
			audioEngine.attach(el)
		}
		audioEngine.apply({ semitones: msg.semitones, tempo: msg.tempo })
		return ensureAudible(needsGraph && audioEngine.crashed ? 'error' : 'applied')
	}

	/** YouTube's player element, with the part of its API we read. */
	type Player = HTMLElement & {
		getVideoData?: () => { video_id?: unknown; title?: unknown } | undefined
	}

	/** The last video reported as playing in the main player. */
	let playing: string | null = null

	/**
	 * Tell the content script which video the main player holds, when that changed.
	 * Only the player API knows once the URL stops naming it: the miniplayer plays
	 * over the feed, and autoplays the next video there without a navigation. During
	 * an ad it still names the video the ad runs before.
	 */
	function reportPlaying(): void {
		let data: ReturnType<NonNullable<Player['getVideoData']>>
		try {
			data = document.querySelector<Player>('#movie_player')?.getVideoData?.()
		} catch {
			return // YouTube's API, not ours: a throw here must not break the page.
		}
		const videoId = data?.video_id
		if (typeof videoId !== 'string' || !videoId || videoId === playing) return
		playing = videoId
		const msg: PlayingMessage = {
			source: 'modulate-page',
			type: 'playing',
			videoId,
			title: typeof data?.title === 'string' ? data.title : null,
		}
		const detail = JSON.stringify(msg)
		for (const ch of channels) ch.dispatchEvent(new CustomEvent(PLAYING_EVENT, { detail }))
	}

	// Media events don't bubble, but a capturing listener on the document hears every
	// element's. `loadstart` marks a new video (or ad) loading; by `loadeddata` and
	// `playing` the player API has caught up with it.
	for (const type of ['loadstart', 'loadeddata', 'playing']) {
		document.addEventListener(
			type,
			(event) => {
				if ((event.target as Element).closest?.('#movie_player')) reportPlaying()
				if (playerMissing && event.target === playerVideo()) {
					playerMissing = false
					if (lastMsg) schedule()
				}
			},
			true,
		)
	}

	// The browser can suspend the context after the build, and the worklet can crash.
	// Re-run the latest apply: it reports what became of the settings, and arms the
	// gesture retry when audio needs one.
	audioEngine.onStateChange(() => {
		if (lastMsg) schedule()
	})

	function onApply(event: Event): void {
		const detail = (event as CustomEvent<unknown>).detail
		if (typeof detail !== 'string') return

		const msg = parseApplyMessage(detail)
		if (!msg) return

		lastMsg = msg
		schedule()
	}

	const adopt: Adopt = (ch) => {
		if (channels.has(ch)) return
		channels.add(ch)
		ch.addEventListener(APPLY_EVENT, onApply)
		// A new listener knows nothing yet: tell it what the player already holds.
		playing = null
		reportPlaying()
	}
	page[INSTANCE_KEY] = adopt
	adopt(channel)

	// Close the AudioContext on real unload only. Skipping bfcache (`persisted`)
	// keeps the frozen graph intact for restore — and avoids re-capturing the same
	// <video> on the way back, which `createMediaElementSource` forbids.
	window.addEventListener('pagehide', (event) => {
		if (!event.persisted) void audioEngine.dispose()
	})
}
