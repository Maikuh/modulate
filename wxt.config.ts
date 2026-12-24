import preact from '@preact/preset-vite'
import { defineConfig } from 'wxt'

// See https://wxt.dev/api/config.html
export default defineConfig({
	modules: ['@wxt-dev/auto-icons'],
	autoIcons: { baseIconPath: 'assets/icon.svg' },
	// The sources ZIP takes every file in the repo; store listing images aren't source.
	zip: { excludeSources: ['store/**'] },
	vite: () => ({ plugins: [preact()] }),
	manifest: ({ browser, manifestVersion }) => ({
		name: 'Modulate',
		description:
			'Change the pitch and speed of YouTube videos. Transpose songs, slow them down at the same pitch, and save settings for each video.',
		// `activeTab`: opening the popup grants it the active tab's URL (no install
		// warning), which tells a YouTube tab that predates an install or update — and
		// so has no content script yet — apart from a tab on another site.
		permissions: ['storage', 'activeTab'],
		...(browser === 'safari' && {
			content_scripts: [
				{
					matches: ['*://*.youtube.com/*'],
					js: ['injected.js'],
					world: 'MAIN',
					run_at: 'document_start',
				},
			],
		}),
		// Grayscale toolbar icon by default; the background script swaps in the
		// colored set per tab while on a video (see entrypoints/background.ts). The
		// disabled set is produced by modules/generate-disabled-icons.ts.
		// WXT adds the popup under the MV2 key before it would convert `action`, and
		// then drops `action`: use the final key.
		[manifestVersion === 2 ? 'browser_action' : 'action']: {
			default_icon: {
				16: 'icons-disabled/16.png',
				32: 'icons-disabled/32.png',
				48: 'icons-disabled/48.png',
				128: 'icons-disabled/128.png',
			},
		},
		// Firefox (AMO) requires a data-collection disclosure. Modulate collects
		// nothing → "none": settings stay in local storage, and the one thing fetched
		// is the options page's thumbnails, from YouTube's image host.
		...(browser === 'firefox' && {
			browser_specific_settings: {
				gecko: {
					id: '{3c1ab0b8-276b-4fb7-a0ad-08b79df38358}',
					data_collection_permissions: { required: ['none'] },
				},
			},
		}),
		// Extension commands are browser-wide: the key is taken on every site, not
		// only YouTube. So none of these may be a text-editing chord. Ctrl+Shift+Arrow
		// is select-by-word on Windows/Linux (Cmd+Shift+Arrow, select-to-line-end, on
		// a Mac, where Chrome maps `Ctrl` to Cmd), and Option+Shift+Arrow is
		// select-by-word on a Mac. Alt+Shift+Arrow edits nothing on Windows/Linux, and
		// on a Mac `MacCtrl` is the real Control key, where Control+Shift+Arrow is free.
		commands: {
			'modulate-pitch-up': {
				suggested_key: { default: 'Alt+Shift+Up', mac: 'MacCtrl+Shift+Up' },
				description: 'Raise pitch a semitone',
			},
			'modulate-pitch-down': {
				suggested_key: { default: 'Alt+Shift+Down', mac: 'MacCtrl+Shift+Down' },
				description: 'Lower pitch a semitone',
			},
			'modulate-tempo-up': {
				suggested_key: { default: 'Alt+Shift+Right', mac: 'MacCtrl+Shift+Right' },
				description: 'Speed up playback',
			},
			'modulate-tempo-down': {
				suggested_key: { default: 'Alt+Shift+Left', mac: 'MacCtrl+Shift+Left' },
				description: 'Slow down playback',
			},
		},
		web_accessible_resources: [
			{
				resources: [
					'signalsmith-processor.js',
					browser === 'safari' ? 'safari-worklet-url.js' : 'injected.js',
				],
				matches: ['*://*.youtube.com/*'],
			},
		],
	}),
})
