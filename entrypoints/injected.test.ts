import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

import {
	APPLY_EVENT,
	CONNECT_EVENT,
	PLAYING_EVENT,
	STATUS_EVENT,
	type ApplyMessage,
} from '@/lib/messaging'

// The real engine needs an AudioContext, which happy-dom does not implement. These
// tests are about the MAIN-world script's own logic — what it decides to call, and
// when — so the engine is a spy surface.
vi.mock('@/lib/audioEngine', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/audioEngine')>()),
	audioEngine: {
		hasGraph: false,
		hasElement: false,
		running: true,
		attach: vi.fn(),
		captured: false,
		crashed: false,
		ensureGraph: vi.fn().mockResolvedValue(undefined),
		apply: vi.fn(),
		resume: vi.fn().mockResolvedValue(undefined),
		dispose: vi.fn().mockResolvedValue(undefined),
		onStateChange: vi.fn(),
	},
}))

import { AudioBlockedError, audioEngine } from '@/lib/audioEngine'

import injected, { INSTANCE_KEY } from './injected'

const engine = vi.mocked(audioEngine)

/**
 * Whether the browser's autoplay policy lets audio start. The real engine asks
 * by starting a context before it captures anything, and rejects with
 * `AudioBlockedError` (capturing nothing) when the answer is no.
 */
function audioAllowed(allowed: boolean): void {
	engine.ensureGraph.mockImplementation(async () => {
		if (!allowed) throw new AudioBlockedError()
		engine.hasGraph = true
		engine.hasElement = true
		engine.captured = true
	})
}
const SCRIPT_URL = 'chrome-extension://abc123/injected.js'
const PROCESSOR_URL = 'chrome-extension://abc123/signalsmith-processor.js'

/** A `<script>` loaded from the extension, as the content script injects it. */
function extensionScript(src = SCRIPT_URL): HTMLScriptElement {
	const script = document.createElement('script')
	script.src = src
	return script
}

function message(overrides: Partial<ApplyMessage> = {}): ApplyMessage {
	return {
		source: 'modulate',
		type: 'apply',
		semitones: 0,
		tempo: 1,
		...overrides,
	}
}

/**
 * The channel the running instance listens on: the `<script>` element its content
 * script injected it with.
 */
let channel: HTMLElement

/** Deliver a payload as the content script does — a JSON string over the channel. */
async function post(msg: unknown, to: EventTarget = channel): Promise<void> {
	const detail = typeof msg === 'string' ? msg : JSON.stringify(msg)
	to.dispatchEvent(new CustomEvent(APPLY_EVENT, { detail }))
	await tick()
}

/** Statuses posted back for the content script, in order. */
function collectStatuses(target: EventTarget = channel): string[] {
	const seen: string[] = []
	target.addEventListener(STATUS_EVENT, (e) => {
		seen.push((JSON.parse((e as CustomEvent<string>).detail) as { status: string }).status)
	})
	return seen
}

async function tick(times = 6) {
	for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0))
}

/**
 * Boot the script, recording the window listeners it registers so they can be
 * torn down afterwards.
 *
 * Every `main()` call builds a fresh closure but adds another 'message' listener
 * to the same shared happy-dom window. Left in place, a later test's post would
 * drive every previous instance too and inflate the spy counts. The recording
 * stays on for the whole test, not just `main()`: the first-gesture retry
 * listeners are added later, from inside an apply, and would otherwise outlive
 * the test holding a stale instance.
 */
let teardown: Array<() => void> = []
let recording: Array<{ mockRestore(): void }> | null = null
function start(script: HTMLElement = extensionScript()): HTMLElement {
	if (!recording) {
		recording = [window, document].map((target: EventTarget) => {
			const added = target.addEventListener.bind(target)
			return vi
				.spyOn(target, 'addEventListener')
				.mockImplementation((type, fn: EventListenerOrEventListenerObject | null, opts) => {
					teardown.push(() => target.removeEventListener(type, fn, opts))
					added(type, fn, opts)
				})
		})
	}
	// Only set while a script executes; the instance reads it synchronously at start.
	Object.defineProperty(document, 'currentScript', { value: script, configurable: true })
	try {
		injected.main()
	} finally {
		Reflect.deleteProperty(document, 'currentScript')
	}
	channel ??= script
	return script
}

/** Put a <video> on the page outside any player, as a feed preview is. */
function mountStray(className = 'html5-main-video'): HTMLVideoElement {
	const el = document.createElement('video')
	el.className = className
	document.body.append(el)
	return el
}

/** Put a <video> in the main player, mounting the player if needed. */
function mountVideo(): HTMLVideoElement {
	let player = document.querySelector('#movie_player')
	if (!player) {
		player = document.createElement('div')
		player.id = 'movie_player'
		document.body.append(player)
	}
	const el = mountStray()
	player.append(el)
	return el
}

beforeEach(() => {
	vi.clearAllMocks()
	engine.hasGraph = false
	engine.hasElement = false
	engine.captured = false
	engine.crashed = false
	engine.running = true
	engine.attach.mockImplementation(() => {
		engine.hasElement = true
	})
	// Like the real engine, a completed build means a graph exists. A hand-set flag
	// alone lets the tests describe states the script can never actually reach.
	audioAllowed(true)
	document.body.innerHTML = ''
})

afterEach(() => {
	Reflect.deleteProperty(window, INSTANCE_KEY)
	channel = undefined as unknown as HTMLElement
	recording?.forEach((spy) => spy.mockRestore())
	recording = null
	teardown.forEach((off) => off())
	teardown = []
	document.body.innerHTML = ''
})

describe('injected script — payload validation', () => {
	beforeEach(() => {
		// Rejected payloads that claim to be ours log a warning; keep the output clean.
		vi.spyOn(console, 'warn').mockImplementation(() => {})
		mountVideo()
		start()
	})

	it('ignores a payload that is not ours', async () => {
		await post({ source: 'something-else', type: 'apply' })
		await post({ source: 'modulate', type: 'not-apply' })
		expect(engine.ensureGraph).not.toHaveBeenCalled()
	})

	it('ignores non-JSON strings without throwing', async () => {
		await post('this is not json')
		await post('{"broken":')
		expect(engine.ensureGraph).not.toHaveBeenCalled()
	})

	// The worklet URL goes straight to audioWorklet.addModule. The MAIN world is
	// shared with page scripts, so anything can post here: the URL comes from where
	// this script was loaded, never from a message.
	it('loads the worklet from beside its own script, whatever a message says', async () => {
		await post({ ...message({ semitones: 3 }), processorUrl: 'https://evil.example/worklet.js' })
		expect(engine.ensureGraph).toHaveBeenCalledWith(expect.anything(), PROCESSOR_URL)
	})

	it('rejects non-finite and non-numeric parameters', async () => {
		await post(message({ semitones: '3' as unknown as number }))
		await post(message({ semitones: 3, tempo: Number.NaN }))
		expect(engine.ensureGraph).not.toHaveBeenCalled()
	})
})

it('accepts a detached channel from the declarative Safari script', async () => {
	const video = mountVideo()
	vi.stubEnv('BROWSER', 'safari')
	try {
		start(document.createElement('script'))
	} finally {
		vi.unstubAllEnvs()
	}
	document.body.append(channel)
	expect(channel.dispatchEvent(new Event(CONNECT_EVENT, { bubbles: true, cancelable: true }))).toBe(
		false,
	)
	channel.remove()
	await post(message({ tempo: 1.25 }))
	expect(engine.attach).toHaveBeenCalledWith(video)
	expect(engine.apply).toHaveBeenCalledWith({ semitones: 0, tempo: 1.25 })
	expect(engine.ensureGraph).not.toHaveBeenCalled()
})

describe('injected script — lazy capture', () => {
	beforeEach(() => {
		mountVideo()
		start()
	})

	// createMediaElementSource is irreversible and routes ALL page audio through
	// the graph. A user with no settings must never have their <video> captured.
	it('never builds a graph for a no-op', async () => {
		await post(message({ semitones: 0, tempo: 1 }))
		expect(engine.ensureGraph).not.toHaveBeenCalled()
		expect(engine.apply).not.toHaveBeenCalled()
	})

	it('builds for a transpose', async () => {
		await post(message({ semitones: 2 }))
		expect(engine.ensureGraph).toHaveBeenCalledWith(expect.anything(), PROCESSOR_URL)
		expect(engine.apply).toHaveBeenCalledWith(expect.objectContaining({ semitones: 2 }))
	})

	// Tempo alone is the element's native time-stretch: no capture at all.
	it('applies tempo alone natively, without a graph', async () => {
		await post(message({ tempo: 1.5 }))
		expect(engine.ensureGraph).not.toHaveBeenCalled()
		expect(engine.attach).toHaveBeenCalledOnce()
		expect(engine.apply).toHaveBeenCalledWith({ semitones: 0, tempo: 1.5 })
	})

	// Leaving a watch page for the feed resolves to a no-op. Re-resolving the
	// element there can match a feed hover-preview, and ensureGraph would take its
	// swap path: dispose the working context and capture the wrong <video>.
	it('bypasses an existing graph in place, without re-resolving the element', async () => {
		engine.hasGraph = true
		engine.hasElement = true
		await post(message({ semitones: 0, tempo: 1 }))

		expect(engine.ensureGraph).not.toHaveBeenCalled()
		expect(engine.apply).toHaveBeenCalledWith(expect.objectContaining({ tempo: 1 }))
		expect(engine.apply).toHaveBeenCalledWith(expect.objectContaining({ semitones: 0 }))
	})
})

describe('injected script — element resolution', () => {
	/** Deliver settings and let the wait for the player run out. */
	async function postAndWaitOut(msg: ApplyMessage): Promise<void> {
		channel.dispatchEvent(new CustomEvent(APPLY_EVENT, { detail: JSON.stringify(msg) }))
		await vi.advanceTimersByTimeAsync(10_000)
	}

	beforeEach(() => {
		vi.useFakeTimers()
		vi.spyOn(console, 'warn').mockImplementation(() => {})
		start()
	})
	afterEach(() => vi.useRealTimers())

	// A preview carries the player's class, and capturing it can't be undone.
	it('waits for the player rather than taking a feed preview', async () => {
		mountStray()
		channel.dispatchEvent(
			new CustomEvent(APPLY_EVENT, { detail: JSON.stringify(message({ semitones: 1 })) }),
		)
		await vi.advanceTimersByTimeAsync(5000)
		expect(engine.ensureGraph).not.toHaveBeenCalled()

		const player = mountVideo()
		await vi.advanceTimersByTimeAsync(0)
		expect(engine.ensureGraph.mock.calls).toEqual([[player, PROCESSOR_URL]])
	})

	it('falls back to any video when no player shows up, without waiting again', async () => {
		const only = mountStray('some-other-player')
		await postAndWaitOut(message({ semitones: 1 }))
		expect(engine.ensureGraph).toHaveBeenLastCalledWith(only, PROCESSOR_URL)

		channel.dispatchEvent(
			new CustomEvent(APPLY_EVENT, { detail: JSON.stringify(message({ semitones: 2 })) }),
		)
		await vi.advanceTimersByTimeAsync(0)
		expect(engine.apply).toHaveBeenLastCalledWith({ semitones: 2, tempo: 1 })
	})

	it('applies to a player that mounts after the wait ran out', async () => {
		await postAndWaitOut(message({ semitones: 1 }))
		expect(engine.ensureGraph).not.toHaveBeenCalled()

		const player = mountVideo()
		player.dispatchEvent(new Event('loadstart'))
		await vi.advanceTimersByTimeAsync(0)

		expect(engine.ensureGraph).toHaveBeenCalledWith(player, PROCESSOR_URL)
	})
})

describe('injected script — player resolution', () => {
	/** A YouTube player container holding a <video>. */
	function mountPlayer(id: string): HTMLVideoElement {
		const player = document.createElement('div')
		player.id = id
		const video = document.createElement('video')
		video.className = 'html5-main-video'
		player.append(video)
		document.body.append(player)
		return video
	}

	const happyWindow = window as Window & { happyDOM?: { setURL?: (url: string) => void } }
	afterEach(() => happyWindow.happyDOM?.setURL?.('http://localhost:3000/'))

	// Feed previews use the player markup too.
	it("prefers the main player's video over one that precedes it", async () => {
		mountPlayer('inline-player')
		const main = mountPlayer('movie_player')
		start()
		await post(message({ semitones: 1 }))
		expect(engine.ensureGraph).toHaveBeenCalledWith(main, PROCESSOR_URL)
	})

	// Once both have been visited, both players stay in the page.
	it('takes the Shorts player on a Shorts page', async () => {
		happyWindow.happyDOM?.setURL?.('https://www.youtube.com/shorts/abc123')
		mountPlayer('movie_player')
		const short = mountPlayer('shorts-player')
		start()
		await post(message({ semitones: 1 }))
		expect(engine.ensureGraph).toHaveBeenCalledWith(short, PROCESSOR_URL)
	})
})

describe('injected script — playing reports', () => {
	let current: { video_id?: unknown; title?: unknown } | undefined
	let video: HTMLVideoElement

	/** The main player, with the one API method the script reads. */
	function mountMainPlayer(getVideoData = () => current): HTMLVideoElement {
		const player = Object.assign(document.createElement('div'), { getVideoData })
		player.id = 'movie_player'
		const el = document.createElement('video')
		player.append(el)
		document.body.append(player)
		return el
	}

	function collectPlaying(target: EventTarget = channel): unknown[] {
		const seen: unknown[] = []
		target.addEventListener(PLAYING_EVENT, (e) => {
			const { videoId, title } = JSON.parse((e as CustomEvent<string>).detail) as {
				videoId: string
				title: string | null
			}
			seen.push({ videoId, title })
		})
		return seen
	}

	beforeEach(() => {
		current = undefined
		video = mountMainPlayer()
	})

	// The miniplayer autoplays the next video over the feed, with no navigation.
	it('reports a new video when the main player loads one', () => {
		start()
		const seen = collectPlaying()

		current = { video_id: 'next123', title: 'Next' }
		video.dispatchEvent(new Event('loadstart'))

		expect(seen).toEqual([{ videoId: 'next123', title: 'Next' }])
	})

	it('reports each video once', () => {
		start()
		const seen = collectPlaying()
		current = { video_id: 'a', title: 'A' }

		for (const type of ['loadstart', 'loadeddata', 'playing']) video.dispatchEvent(new Event(type))
		current = { video_id: 'b', title: 'B' }
		video.dispatchEvent(new Event('playing'))

		expect(seen).toEqual([
			{ videoId: 'a', title: 'A' },
			{ videoId: 'b', title: 'B' },
		])
	})

	it('tells a newly adopted channel what is already playing', () => {
		current = { video_id: 'a', title: 'A' }
		const script = extensionScript()
		const seen = collectPlaying(script)
		start(script)
		expect(seen).toEqual([{ videoId: 'a', title: 'A' }])
	})

	it('ignores media events from other players', () => {
		start()
		const seen = collectPlaying()
		current = { video_id: 'a' }
		mountStray('preview').dispatchEvent(new Event('loadstart'))
		expect(seen).toEqual([])
	})

	// YouTube's API, not ours: nothing it does may break the page.
	it('survives a player API that throws or answers nonsense', () => {
		document.body.innerHTML = ''
		const el = mountMainPlayer(() => {
			throw new Error('player not ready')
		})
		start()
		const seen = collectPlaying()
		expect(() => el.dispatchEvent(new Event('loadstart'))).not.toThrow()

		document.body.innerHTML = ''
		const other = mountMainPlayer(() => ({ video_id: 42 }))
		other.dispatchEvent(new Event('loadstart'))
		expect(seen).toEqual([])
	})
})

describe('injected script — media lifecycle replay', () => {
	let video: HTMLVideoElement

	beforeEach(async () => {
		video = mountVideo()
		start()
		await post(message({ semitones: 5, tempo: 1.5 }))
		engine.hasGraph = true
		vi.clearAllMocks()
	})

	// yt-navigate-finish fires before the media is ready, so without this the next
	// clip starts playing untransposed.
	it.each(['loadstart', 'emptied'])('replays the last settings on %s', async (type) => {
		video.dispatchEvent(new Event(type))
		await tick()

		expect(engine.apply).toHaveBeenCalledWith(expect.objectContaining({ semitones: 5 }))
		expect(engine.apply).toHaveBeenCalledWith(expect.objectContaining({ tempo: 1.5 }))
	})

	it('does nothing on a media event before any settings have arrived', async () => {
		teardown.forEach((off) => off())
		teardown = []
		Reflect.deleteProperty(window, INSTANCE_KEY)
		channel = undefined as unknown as HTMLElement
		vi.clearAllMocks()
		const fresh = mountVideo()
		start()

		fresh.dispatchEvent(new Event('loadstart'))
		await tick()

		expect(engine.apply).not.toHaveBeenCalled()
	})

	describe('ratechange', () => {
		it('re-applies when YouTube diverges the rate from ours', async () => {
			video.playbackRate = 1 // YouTube reset it; we asked for 1.5
			video.dispatchEvent(new Event('ratechange'))
			await tick()

			expect(engine.apply).toHaveBeenCalledWith(expect.objectContaining({ tempo: 1.5 }))
		})

		// This guard is what stops apply → playbackRate → ratechange → apply from
		// looping on the audio thread.
		it('ignores the ratechange our own tempo apply caused', async () => {
			video.playbackRate = 1.5 // already what we asked for
			video.dispatchEvent(new Event('ratechange'))
			await tick()

			expect(engine.apply).not.toHaveBeenCalled()
		})

		// At tempo 1 the engine hands playbackRate back to the page, so YouTube's own
		// speed menu owns it and we must not fight it.
		it('leaves the rate alone when our tempo is 1', async () => {
			await post(message({ semitones: 5, tempo: 1 }))
			vi.clearAllMocks()

			video.playbackRate = 2 // the viewer picked 2x in YouTube's menu
			video.dispatchEvent(new Event('ratechange'))
			await tick()

			expect(engine.apply).not.toHaveBeenCalled()
		})
	})

	// YouTube swaps the element for ads and the miniplayer. The listeners have to
	// move with it, and must not stay doubled up on the old one.
	it('moves the listeners when the element is swapped', async () => {
		const replacement = mountVideo()
		video.remove()
		await post(message({ semitones: 7, tempo: 1.25 }))
		vi.clearAllMocks()

		replacement.dispatchEvent(new Event('loadstart'))
		await tick()
		expect(engine.apply).toHaveBeenCalledWith(expect.objectContaining({ semitones: 7 }))

		vi.clearAllMocks()
		video.dispatchEvent(new Event('loadstart'))
		await tick()
		expect(engine.apply).not.toHaveBeenCalled()
	})

	// One replay per event, however many applies preceded it. Note the DOM itself
	// dedupes repeat `addEventListener` calls with the same function reference, so
	// this pins the observable behavior rather than `trackVideo`'s early return.
	it('replays once per event, not once per apply', async () => {
		await post(message({ semitones: 3, tempo: 1.1 }))
		await post(message({ semitones: 4, tempo: 1.2 }))
		vi.clearAllMocks()

		video.dispatchEvent(new Event('loadstart'))
		await tick()

		expect(engine.apply).toHaveBeenCalledOnce()
	})
})

describe('injected script — autoplay gate', () => {
	// Capturing into a context that never starts plays the element silently, which
	// is unrecoverable — so when the browser says no, the build waits for a gesture.
	it('waits for a gesture in the page when the browser will not start audio', async () => {
		audioAllowed(false)
		mountVideo()
		start()

		await post(message({ semitones: 4 }))
		expect(engine.apply).not.toHaveBeenCalledWith(expect.objectContaining({ semitones: 4 }))

		// A real pointerdown grants the page activation, so the browser now says yes.
		audioAllowed(true)
		window.dispatchEvent(new Event('pointerdown'))
		await tick()

		expect(engine.apply).toHaveBeenCalledWith({ semitones: 4, tempo: 1 })
	})

	// The point of asking the browser instead of reading `userActivation`: Chrome
	// lets sites with high media engagement (YouTube, for its regulars) start audio
	// before any click, and the change made from the popup should land at once.
	it('applies at once when the browser allows audio without user activation', async () => {
		Object.defineProperty(navigator, 'userActivation', {
			value: { hasBeenActive: false, isActive: false },
			configurable: true,
		})
		try {
			mountVideo()
			start()

			await post(message({ semitones: 4 }))

			expect(engine.apply).toHaveBeenCalledWith({ semitones: 4, tempo: 1 })
		} finally {
			Reflect.deleteProperty(navigator, 'userActivation')
		}
	})

	// Every ask opens and closes a context (and Chrome logs a warning for it), so a
	// refusal holds until the page sees a gesture rather than being re-asked per trigger.
	it('asks the browser once, not on every trigger, while waiting', async () => {
		audioAllowed(false)
		const video = mountVideo()
		start()

		await post(message({ semitones: 4 }))
		await post(message({ semitones: 5 }))
		video.dispatchEvent(new Event('loadstart'))
		await tick()

		expect(engine.ensureGraph).toHaveBeenCalledOnce()
	})

	it('keeps waiting when the browser still refuses after a gesture', async () => {
		audioAllowed(false)
		mountVideo()
		start()
		const seen: string[] = []
		channel.addEventListener(STATUS_EVENT, (e) => seen.push((e as CustomEvent<string>).detail))

		await post(message({ semitones: 4 }))
		window.dispatchEvent(new Event('pointerdown'))
		await tick()

		expect(engine.ensureGraph).toHaveBeenCalledTimes(2)
		expect(engine.apply).not.toHaveBeenCalledWith(expect.objectContaining({ semitones: 4 }))
		expect(seen.at(-1)).toContain('waiting-for-gesture')
	})

	// The tempo needs no audio context, so it plays natively while the transpose waits.
	it('applies the tempo natively while the transpose waits for a gesture', async () => {
		audioAllowed(false)
		mountVideo()
		start()

		await post(message({ semitones: 4, tempo: 1.25 }))
		expect(engine.apply).toHaveBeenLastCalledWith({ semitones: 0, tempo: 1.25 }, { native: true })

		// Still refused, and not asked again — but a tempo nudge still lands.
		await post(message({ semitones: 4, tempo: 1.5 }))
		expect(engine.ensureGraph).toHaveBeenCalledOnce()
		expect(engine.apply).toHaveBeenLastCalledWith({ semitones: 0, tempo: 1.5 }, { native: true })
	})

	it('needs no gesture for tempo alone', async () => {
		audioAllowed(false)
		mountVideo()
		start()

		await post(message({ tempo: 0.75 }))

		expect(engine.ensureGraph).not.toHaveBeenCalled()
		expect(engine.apply).toHaveBeenCalledWith({ semitones: 0, tempo: 0.75 })
	})
})

describe('injected script — latest settings win', () => {
	// Set +4 on an autoplaying page nobody clicked, press Reset, then click: the
	// click must apply the reset, not the change it replaced.
	it('does not replay a queued change the user has since reset', async () => {
		audioAllowed(false)
		mountVideo()
		start()

		await post(message({ semitones: 4 }))
		await post(message())
		audioAllowed(true)
		window.dispatchEvent(new Event('pointerdown'))
		await tick()

		expect(engine.ensureGraph).toHaveBeenCalledOnce() // Only the refused ask.
		expect(engine.apply).not.toHaveBeenCalledWith(expect.objectContaining({ semitones: 4 }))
	})

	it('applies the newest change on the first gesture', async () => {
		audioAllowed(false)
		mountVideo()
		start()

		await post(message({ semitones: 4 }))
		await post(message({ semitones: 6 }))
		audioAllowed(true)
		engine.apply.mockClear()
		engine.ensureGraph.mockClear()
		window.dispatchEvent(new Event('keydown'))
		// WebKit needs the context to start while the gesture is still on the stack.
		expect(engine.ensureGraph).toHaveBeenCalledOnce()
		await tick()

		expect(engine.apply).toHaveBeenCalledOnce()
		expect(engine.apply).toHaveBeenCalledWith({ semitones: 6, tempo: 1 })
	})

	// A reset arriving while the first build is still in flight used to return
	// early (no graph yet), and the older +4 then landed once the build finished.
	it('does not let an in-flight build apply settings that were since reset', async () => {
		mountVideo()
		start()
		let release!: () => void
		engine.ensureGraph.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					release = () => {
						engine.hasGraph = true
						engine.hasElement = true
						resolve()
					}
				}),
		)

		await post(message({ semitones: 4 }))
		await post(message())
		release()
		await tick()

		expect(engine.apply).not.toHaveBeenCalledWith(expect.objectContaining({ semitones: 4 }))
		expect(engine.apply).toHaveBeenLastCalledWith({ semitones: 0, tempo: 1 })
	})

	it('runs one apply at a time and ends on the latest message', async () => {
		mountVideo()
		start()
		let release!: () => void
		engine.ensureGraph.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					release = () => {
						engine.hasGraph = true
						engine.hasElement = true
						resolve()
					}
				}),
		)

		await post(message({ semitones: 1 }))
		await post(message({ semitones: 2 }))
		await post(message({ semitones: 3 }))
		release()
		await tick()

		expect(engine.apply).toHaveBeenCalledOnce()
		expect(engine.apply).toHaveBeenCalledWith({ semitones: 3, tempo: 1 })
	})
})

describe('injected script — waiting for the player', () => {
	it('applies once a late-mounting <video> appears', async () => {
		start()
		await post(message({ semitones: 2 }))
		expect(engine.ensureGraph).not.toHaveBeenCalled()

		const el = mountVideo()
		await tick()

		expect(engine.ensureGraph).toHaveBeenCalledWith(el, PROCESSOR_URL)
	})

	it('gives up with a warning when no <video> ever appears', async () => {
		vi.useFakeTimers()
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			start()
			channel.dispatchEvent(
				new CustomEvent(APPLY_EVENT, { detail: JSON.stringify(message({ semitones: 2 })) }),
			)
			await vi.advanceTimersByTimeAsync(10_000)

			expect(warn).toHaveBeenCalledWith(expect.stringContaining('no <video> found'))
			expect(engine.ensureGraph).not.toHaveBeenCalled()
		} finally {
			vi.useRealTimers()
		}
	})
})

describe('injected script — context that will not start', () => {
	// The build only captures into a running context, but a browser can suspend it
	// later; the captured element then plays silently until a gesture resumes it.
	it('warns and retries on the next gesture', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		engine.running = false
		mountVideo()
		start()

		await post(message({ semitones: 3 }))
		expect(warn).toHaveBeenCalledWith(expect.stringContaining('did not resume'))

		engine.running = true
		vi.clearAllMocks()
		window.dispatchEvent(new Event('pointerdown'))
		await tick()

		expect(engine.resume).toHaveBeenCalled()
		expect(engine.apply).toHaveBeenCalledWith({ semitones: 3, tempo: 1 })
	})
})

describe('injected script — pagehide', () => {
	beforeEach(() => start())

	/** happy-dom's PageTransitionEvent ignores the `persisted` init field. */
	function pagehide(persisted: boolean): Event {
		const event = new Event('pagehide')
		Object.defineProperty(event, 'persisted', { value: persisted })
		return event
	}

	// Disposing into bfcache closes the context; on the way back the same <video>
	// cannot be captured again and stays muted.
	it('keeps the graph when the page enters bfcache', () => {
		window.dispatchEvent(pagehide(true))
		expect(engine.dispose).not.toHaveBeenCalled()
	})

	it('disposes the graph on a real unload', () => {
		window.dispatchEvent(pagehide(false))
		expect(engine.dispose).toHaveBeenCalledOnce()
	})
})

describe('injected script — channel', () => {
	it('refuses to run from a script the extension did not load', () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {})
		mountVideo()
		start(extensionScript('https://www.youtube.com/s/injected.js'))
		expect(error).toHaveBeenCalledWith(expect.stringContaining('not loaded from the extension'))
		expect(Reflect.get(window, INSTANCE_KEY)).toBeUndefined()
	})

	// window.postMessage is readable and forgeable by every script in the page.
	it('ignores apply messages posted page-wide', async () => {
		mountVideo()
		start()

		window.dispatchEvent(
			new MessageEvent('message', {
				data: JSON.stringify(message({ semitones: 2 })),
				source: window,
			}),
		)
		await tick()

		expect(engine.ensureGraph).not.toHaveBeenCalled()
	})

	it('stays quiet without a <script> to talk over', () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {})
		injected.main()
		expect(error).toHaveBeenCalledWith(expect.stringContaining('without a <script>'))
		expect(Reflect.get(window, INSTANCE_KEY)).toBeUndefined()
	})
})

describe('injected script — single instance', () => {
	// A second copy (Firefox re-injects on update) could never capture the element
	// the first one already owns, and would churn a context on every trigger.
	it('leaves the page to the instance already running', async () => {
		mountVideo()
		start()
		start()

		await post(message({ semitones: 2 }))

		expect(engine.ensureGraph).toHaveBeenCalledOnce()
	})

	// The new content script talks over its own <script>; the instance that owns the
	// element must hear it, and answer there.
	it("hands a later copy's channel to the running instance", async () => {
		mountVideo()
		start()
		const second = start()
		const seen = collectStatuses(second)

		await post(message({ semitones: 3 }), second)

		expect(engine.apply).toHaveBeenCalledWith({ semitones: 3, tempo: 1 })
		expect(seen).toEqual(['applied'])
	})
})

describe('injected script — ads', () => {
	let player: HTMLElement
	let video: HTMLVideoElement

	beforeEach(() => {
		player = document.createElement('div')
		player.id = 'movie_player'
		player.className = 'html5-video-player'
		video = document.createElement('video')
		video.className = 'html5-main-video'
		player.append(video)
		document.body.append(player)
	})

	const ad = (on: boolean) => player.classList.toggle('ad-showing', on)

	// The settings are the video's; the ad plays in the same <video>.
	it('plays an ad untouched, capturing nothing for it', async () => {
		ad(true)
		start()
		const seen = collectStatuses()

		await post(message({ semitones: 3, tempo: 1.5 }))

		expect(engine.ensureGraph).not.toHaveBeenCalled()
		expect(engine.apply).toHaveBeenLastCalledWith({ semitones: 0, tempo: 1 })
		expect(seen).toEqual(['ad'])
	})

	it('applies the settings once the ad ends', async () => {
		ad(true)
		start()
		const seen = collectStatuses()
		await post(message({ semitones: 3, tempo: 1.5 }))

		ad(false)
		await tick()

		expect(engine.ensureGraph).toHaveBeenCalledWith(video, PROCESSOR_URL)
		expect(engine.apply).toHaveBeenLastCalledWith({ semitones: 3, tempo: 1.5 })
		expect(seen).toEqual(['ad', 'applied'])
	})

	it('stands down when an ad starts mid-video', async () => {
		start()
		const seen = collectStatuses()
		await post(message({ semitones: 3 }))

		ad(true)
		await tick()

		expect(engine.apply).toHaveBeenLastCalledWith({ semitones: 0, tempo: 1 })
		expect(seen).toEqual(['applied', 'ad'])
	})

	// The player's class changes constantly (hover, controls, buffering).
	it('ignores class changes that are not the ad flag', async () => {
		start()
		await post(message({ semitones: 3 }))
		vi.clearAllMocks()

		player.classList.add('ytp-autohide')
		player.classList.remove('ytp-autohide')
		await tick()

		expect(engine.apply).not.toHaveBeenCalled()
	})

	// During an ad the rate is the page's: our tempo is off until it ends.
	it("does not fight the ad's rate", async () => {
		ad(true)
		start()
		await post(message({ tempo: 1.5 }))
		vi.clearAllMocks()

		video.dispatchEvent(new Event('ratechange'))
		await tick()

		expect(engine.apply).not.toHaveBeenCalled()
	})
})

describe('injected script — context state changes', () => {
	/** The listener the script handed the engine. */
	const stateChanged = () => engine.onStateChange.mock.calls.at(-1)![0]

	// A suspended context silences the captured element while the badge says applied.
	it('reports the wait when the browser suspends audio, and the return when it resumes', async () => {
		mountVideo()
		start()
		const seen = collectStatuses()
		await post(message({ semitones: 2 }))
		expect(seen).toEqual(['applied'])

		engine.running = false
		stateChanged()()
		await tick()
		expect(seen.at(-1)).toBe('waiting-for-gesture')

		engine.running = true
		stateChanged()()
		await tick()
		expect(seen.at(-1)).toBe('applied')
	})

	it('does nothing before any settings arrived', async () => {
		mountVideo()
		start()
		stateChanged()()
		await tick()
		expect(engine.apply).not.toHaveBeenCalled()
	})
})

describe('injected script — status reports', () => {
	it('reports applied once the settings are live', async () => {
		mountVideo()
		start()
		const seen = collectStatuses()

		await post(message({ semitones: 2 }))

		expect(seen).toEqual(['applied'])
	})

	it('reports applied for tempo alone, with no graph', async () => {
		mountVideo()
		start()
		const seen = collectStatuses()

		await post(message({ tempo: 1.5 }))

		expect(seen).toEqual(['applied'])
	})

	it('reports idle for a no-op that captured nothing', async () => {
		mountVideo()
		start()
		const seen = collectStatuses()

		await post(message())

		expect(seen).toEqual(['idle'])
	})

	it('reports that it is waiting for a click in the page', async () => {
		audioAllowed(false)
		mountVideo()
		start()
		const seen = collectStatuses()

		await post(message({ semitones: 2 }))

		expect(seen).toEqual(['waiting-for-gesture'])
	})

	it('reports an engine failure', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {})
		engine.ensureGraph.mockRejectedValueOnce(new Error('404'))
		mountVideo()
		start()
		const seen = collectStatuses()

		await post(message({ semitones: 2 }))

		expect(seen).toEqual(['error'])
	})
})
