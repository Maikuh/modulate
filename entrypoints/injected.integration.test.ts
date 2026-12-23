import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { APPLY_EVENT, STATUS_EVENT } from '@/lib/messaging'
import {
	FakeAudioContext,
	FakeStretch,
	fakeStretchModule,
	installFakeAudio,
} from '@/lib/testing/fakeAudio'

// The page script and the real engine together, on fake Web Audio. Their own specs
// each stand the other side in, so a disagreement between the two shows only here.
vi.mock('@/lib/stretchNode', () => fakeStretchModule)

const WATCH = 'https://www.youtube.com/watch?v=abc'
const SHORT = 'https://www.youtube.com/shorts/def'
const happyWindow = window as Window & { happyDOM?: { setURL?: (url: string) => void } }

let channel: HTMLScriptElement
let statuses: string[]
let teardown: Array<() => void> = []

async function tick(times = 12) {
	for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0))
}

function goTo(url: string): void {
	happyWindow.happyDOM?.setURL?.(url)
}

function mountPlayer(id: 'movie_player' | 'shorts-player'): HTMLVideoElement {
	const player = document.createElement('div')
	player.id = id
	player.className = 'html5-video-player'
	const video = document.createElement('video')
	player.append(video)
	document.body.append(player)
	return video
}

async function apply(semitones: number, tempo: number): Promise<void> {
	const detail = JSON.stringify({ source: 'modulate', type: 'apply', semitones, tempo })
	channel.dispatchEvent(new CustomEvent(APPLY_EVENT, { detail }))
	await tick()
}

const ctx = () => FakeAudioContext.current()
const worklet = () => FakeStretch.byContext.get(ctx())!
/** Whether `video` plays through the worklet rather than straight to the speakers. */
const processed = (video: HTMLVideoElement) =>
	ctx().sources.get(video)!.outputs.has(worklet().input)

beforeEach(async () => {
	installFakeAudio()
	goTo(WATCH)
	statuses = []
	vi.spyOn(console, 'debug').mockImplementation(() => {})

	// Both modules hold state for the page's lifetime: a fresh page needs fresh ones.
	vi.resetModules()
	const { default: injected, INSTANCE_KEY } = await import('./injected')
	teardown.push(() => Reflect.deleteProperty(window, INSTANCE_KEY))
	for (const target of [window, document]) {
		const add = target.addEventListener.bind(target) as EventTarget['addEventListener']
		vi.spyOn(target as EventTarget, 'addEventListener').mockImplementation((type, fn, opts) => {
			teardown.push(() => target.removeEventListener(type, fn as EventListener, opts))
			add(type, fn, opts)
		})
	}

	channel = document.createElement('script')
	channel.src = 'chrome-extension://abc123/injected.js'
	channel.addEventListener(STATUS_EVENT, (e) => {
		statuses.push((JSON.parse((e as CustomEvent<string>).detail) as { status: string }).status)
	})
	Object.defineProperty(document, 'currentScript', { value: channel, configurable: true })
	injected.main()
	Reflect.deleteProperty(document, 'currentScript')
})

afterEach(() => {
	teardown.forEach((off) => off())
	teardown = []
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
	document.body.innerHTML = ''
	goTo('http://localhost:3000/')
})

describe('page script and engine — switching players', () => {
	it('drives the watch player again after a Short played at its own speed', async () => {
		const watch = mountPlayer('movie_player')
		const short = mountPlayer('shorts-player')
		await apply(2, 1.25)
		goTo(SHORT)
		await apply(0, 1.5)
		expect([watch.playbackRate, short.playbackRate]).toEqual([1, 1.5])

		goTo(WATCH)
		await apply(2, 1.25)

		expect([watch.playbackRate, short.playbackRate]).toEqual([1.25, 1])
		expect([watch.preservesPitch, short.preservesPitch]).toEqual([false, true])
		expect(processed(watch)).toBe(true)
	})
})

describe('page script and engine — a context the browser suspends', () => {
	// A captured element is silent then, whatever the settings ask for.
	it.each([
		['at the no-op', () => apply(0, 1)],
		[
			'during an ad',
			async () => {
				document.querySelector('#movie_player')!.classList.add('ad-showing')
				await tick()
			},
		],
	])('resumes a captured video %s', async (_, reach) => {
		mountPlayer('movie_player')
		await apply(2, 1)
		await reach()

		ctx().setState('suspended')
		await tick()

		expect(ctx().state).toBe('running')
	})

	it('waits for a click when the browser refuses to resume at the no-op', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {})
		mountPlayer('movie_player')
		await apply(2, 1)
		await apply(0, 1)
		FakeAudioContext.allowStart = false
		ctx().setState('suspended')
		await vi.waitFor(() => expect(statuses.at(-1)).toBe('waiting-for-gesture'))

		FakeAudioContext.allowStart = true
		window.dispatchEvent(new Event('pointerdown'))
		await tick()

		expect(ctx().state).toBe('running')
		expect(statuses.at(-1)).toBe('applied')
	})
})

describe('page script and engine — failures', () => {
	beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => {}))

	// Another extension got to the element first.
	it.each([
		{ before: 1.5, asked: 1 },
		{ before: 1, asked: 1.5 },
	])('plays at $asked× when capture fails after $before×', async ({ before, asked }) => {
		const video = mountPlayer('movie_player')
		FakeAudioContext.captured.add(video)
		await apply(0, before)

		await apply(3, asked)

		expect(video.playbackRate).toBe(asked)
		expect(video.preservesPitch).toBe(true)
		expect(statuses.at(-1)).toBe('error')
	})

	it('reports a worklet that crashed, until nothing needs it', async () => {
		const video = mountPlayer('movie_player')
		await apply(3, 1.25)

		worklet().input.dispatchEvent(new Event('processorerror'))
		await tick()
		expect(statuses.at(-1)).toBe('error')
		expect(processed(video)).toBe(false)
		expect(video.playbackRate).toBe(1.25)

		await apply(4, 1)
		expect(statuses.at(-1)).toBe('error')
		await apply(0, 1)
		expect(statuses.at(-1)).toBe('applied')
	})
})
