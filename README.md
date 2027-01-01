# GetSubtitle

Minimal Chrome extension (Manifest V3) to detect and save unencrypted subtitles as clean `.srt` or `.vtt` files across streaming sites, with optional built-in subtitle translation (133 languages, no API key required).

## Features

- **Universal detection:** Reads unencrypted DASH (`.mpd`), HLS (`.m3u8`), WebVTT, TTML/DFXP, SRT, ASS/SSA, YouTube JSON3/XML timedtext, structured playback metadata, and HTML5 `<video>` `TextTrack`s.
- **Clean output:** Automatic multi-period stitching, duplicate timestamp merging, language/variant deduplication, safe filename sanitization, and timing offset (`±0.5s` or custom).
- **SDH cleanup:** Optional removal of sound-effect brackets (`[music]`, `[clicking]`), speaker labels (`VERNON:`, `Aunt Petunia:`), and UTF-8 BOM support for legacy players.
- **Built-in translation (133 languages):** Keyless Google Translate integration with endpoint fallback, inline HTML tag stripping/rewrapping (`<i>`, `<b>`, `<u>`), ALL-CAPS sentence-case normalization, deduplication, and binary-split alignment safety.
- **Batch & utility actions:** One-click copy, live preview, batch save, and searchable language pickers for both source tracks and translation targets.

## Install (Unpacked)

1. Download or clone this repository.
2. Open `chrome://extensions` in Chrome.
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the `GetSubtitle` folder.

## Project Structure

```text
GetSubtitle/
├── manifest.json          # Chrome Manifest V3 configuration
├── popup/                 # Minimal extension popup UI (HTML / CSS / JS)
├── src/
│   ├── background.js      # MV3 service worker (sniffer, batch fetch, downloads)
│   ├── content.js         # Isolated-world bridge & player TextTrack observer
│   ├── pageHook.js        # Main-world passive observer for manifests/captions
│   ├── subtitleEngine.js  # MPD/HLS/VTT/TTML/JSON3/XML/ASS parsers & normalizer
│   └── translator.js      # Keyless 133-language batch translator
├── icons/                 # Toolbar icons & vector logo
├── fonts/                 # Bundled Inter & Noto Sans Sinhala fonts
└── tests/                 # Parser stress tests & service worker integration tests
```

## Development Checks

```bash
npm run check
npm test
```

## Disclaimer

Disclaimer: This extension only reads unencrypted subtitle tracks already loaded by the browser. It does not bypass DRM or decrypt protected content.

## License

[MIT](LICENSE)
