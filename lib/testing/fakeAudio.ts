import { vi } from 'vitest'

/**
 * happy-dom implements no Web Audio at all, so the graph gets a hand-rolled fake.
 *
 * It models only what the engine's invariants depend on — who is connected to
 * whom, how many contexts are live, and how many times an element was captured.
 * Those are exactly the properties that mute audio or exhaust the browser's
 * context cap when they regress, and none of them are observable any other way
 * short of loading the extension onto a real page.
 */
export class FakeNode extends EventTarget {
	readonly outputs = new Set<FakeNode>()

	connect(target: FakeNode): FakeNode {
		this.outputs.add(target)
		return target
	}

	disconnect(): void {
		this.outputs.clear()
	}

	/** Whether a path exists from here to `target`, however many hops. */
	reaches(target: FakeNode, seen = new Set<FakeNode>()): boolean {
		if (this.outputs.has(target)) return true
		for (const out of this.outputs) {
			if (seen.has(out)) continue
			seen.add(out)
			if (out.reaches(target, seen)) return true
		}
		return false
	}
}

/**
 * The stretch node `createStretchNode` hands back for each context: the worklet
 * (`input`) wired permanently to its output stage (`output`), as the real one is.
 */
export class FakeStretch {
	/** Stands in for the worklet module load; tests make it fail or block. */
	static load = vi.fn<(ctx: unknown, url: string) => Promise<void>>()
	/** The node built for each context, so tests can reach it. */
	static byContext = new WeakMap<FakeAudioContext, FakeStretch>()

	readonly input = new FakeNode()
	readonly output = new FakeNode()
	/** What the engine last asked the worklet for. */
	semitones = 0
	tempo = 1
	active = false
	set = vi.fn((semitones: number, tempo: number) => {
		this.semitones = semitones
		this.tempo = tempo
	})
	setActive = vi.fn((active: boolean) => {
		this.active = active
	})

	constructor(ctx: FakeAudioContext) {
		this.input.connect(this.output)
		FakeStretch.byContext.set(ctx, this)
	}
}

export class FakeAudioContext extends EventTarget {
	static live = 0
	static created: FakeAudioContext[] = []
	/** Elements captured across ALL contexts — the restriction is per document. */
	static captured = new Set<unknown>()

	state: 'suspended' | 'running' | 'closed' = 'suspended'
	destination = new FakeNode()
	closeCalls = 0
	/** The source node this context handed out last, so tests can reach it. */
	source?: FakeNode
	/** Every source node it handed out, by element. */
	readonly sources = new Map<unknown, FakeNode>()

	constructor(_opts?: unknown) {
		super()
		FakeAudioContext.live++
		FakeAudioContext.created.push(this)
	}

	createMediaElementSource(el: unknown): FakeNode {
		if (FakeAudioContext.captured.has(el)) {
			throw new DOMException('already connected previously', 'InvalidStateError')
		}
		FakeAudioContext.captured.add(el)
		this.source = new FakeNode()
		this.sources.set(el, this.source)
		return this.source
	}

	/**
	 * Whether the autoplay policy lets a context start. When it doesn't, `resume()`
	 * stays pending, as the spec has it — it neither resolves nor rejects.
	 */
	static allowStart = true

	resume(): Promise<void> {
		if (!FakeAudioContext.allowStart) return new Promise(() => {})
		this.setState('running')
		return Promise.resolve()
	}

	/** Change state and announce it, as a real context does. */
	setState(state: FakeAudioContext['state']): void {
		if (state === this.state) return
		this.state = state
		this.dispatchEvent(new Event('statechange'))
	}

	async close(): Promise<void> {
		this.closeCalls++
		if (this.state !== 'closed') FakeAudioContext.live--
		this.setState('closed')
	}

	static reset(): void {
		FakeAudioContext.allowStart = true
		FakeAudioContext.live = 0
		FakeAudioContext.created = []
		FakeAudioContext.captured = new Set()
	}

	/** The context built most recently. */
	static current(): FakeAudioContext {
		const ctx = FakeAudioContext.created.at(-1)
		if (!ctx) throw new Error('no context was built')
		return ctx
	}
}

/** Stands in for `@/lib/stretchNode`: `vi.mock(path, () => fakeStretchModule)`. */
export const fakeStretchModule = {
	createStretchNode: async (ctx: FakeAudioContext, url: string) => {
		await FakeStretch.load(ctx, url)
		return new FakeStretch(ctx)
	},
}

/** Install the fakes in a clean state. Undo with `vi.unstubAllGlobals()`. */
export function installFakeAudio(): void {
	FakeAudioContext.reset()
	FakeStretch.load = vi.fn<(ctx: unknown, url: string) => Promise<void>>().mockResolvedValue()
	vi.stubGlobal('AudioContext', FakeAudioContext)
}
