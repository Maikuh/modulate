import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'

import sharp from 'sharp'
import { defineWxtModule } from 'wxt/modules'

// Generate a grayscale "disabled" icon set alongside the colored set that
// `@wxt-dev/auto-icons` produces from `assets/icon.svg`. The background script
// swaps to these per tab when the tab isn't a YouTube watch page (see
// `entrypoints/background.ts`). Both sets come from that one source image, so
// no derived PNG is committed.
const SIZES = [128, 48, 32, 16]
const DIR = 'icons-disabled'

export default defineWxtModule((wxt) => {
	const src = resolve(wxt.config.srcDir, 'assets/icon.svg')

	wxt.hooks.hook('build:done', async (wxt, output) => {
		await mkdir(resolve(wxt.config.outDir, DIR), { recursive: true })
		for (const size of SIZES) {
			await sharp(src)
				.resize(size)
				.grayscale()
				.png()
				.toFile(resolve(wxt.config.outDir, `${DIR}/${size}.png`))
			output.publicAssets.push({ type: 'asset', fileName: `${DIR}/${size}.png` })
		}
	})

	// Register the generated files in WXT's `PublicPath` union (derived from
	// `public/`, which doesn't hold these), so they type-check wherever a public
	// path is expected, e.g. `browser.runtime.getURL`.
	wxt.hooks.hook('prepare:publicPaths', (_, paths) => {
		for (const size of SIZES) paths.push(`${DIR}/${size}.png`)
	})
})
