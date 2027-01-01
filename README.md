# GetSubtitle — Free Chrome Subtitle Downloader & Extractor (SRT / VTT)

**GetSubtitle** is a free, open-source Manifest V3 Chrome extension to detect, extract, translate, and download unencrypted subtitles as clean **`.srt`** or **`.vtt`** files from **Netflix**, **HBO Max / Max**, **Prime Video**, **YouTube**, and HTML5 video players.

No accounts, no API keys, and no external uploads required to save subtitles.

## How to Download Subtitles from Netflix, HBO Max, Prime Video & YouTube

1. Install **GetSubtitle** in Chrome (**Load unpacked** from this repository).
2. Play a video on **Netflix**, **HBO Max / Max**, **Prime Video**, **YouTube**, **Disney+**, **Hulu**, or **Apple TV+**.
3. Click the **GetSubtitle** icon in your Chrome toolbar.
4. Search and pick your subtitle language (or choose a **Translate** language from **133 languages**).
5. Click **Download SRT** or **Download VTT**.

### How to Download Subtitles from HBO Max (Get SRT from Max)

Open the movie or episode on **HBO Max / Max**, press play, open **GetSubtitle**, choose your language, and click **Download SRT** or **Download VTT**. Multi-period tracks are stitched automatically into one complete subtitle file, and duplicate positioned captions are merged cleanly.

### How to Download Subtitles from Prime Video

Start playing your video on **Amazon Prime Video**, open **GetSubtitle**, select from the detected subtitle or forced narrative tracks, and save the `.srt` or `.vtt` file locally.

### How to Extract Subtitles from Netflix

Open **GetSubtitle** while playing a video on **Netflix** to detect any available unencrypted subtitle track and export it as clean `.srt` or `.vtt`.

### How to Download YouTube Subtitles as SRT or VTT

Play any **YouTube** video with captions or auto-generated subtitles, open **GetSubtitle**, choose the language, and save the **JSON3 / XML** timedtext captions straight to `.srt` or `.vtt`.

### How to Extract Subtitles from Disney+, Hulu, Apple TV+ & Crunchyroll

Start playback and click the refresh button in **GetSubtitle** if tracks load dynamically. It works with standard **DASH (`.mpd`)**, **HLS (`.m3u8`)**, and HTML5 `<video>` `TextTrack` captions across streaming players.

*Not affiliated with or endorsed by any of the streaming services listed above.*

## Convert WebVTT, TTML, DFXP & ASS Subtitles to SRT

**GetSubtitle** automatically parses **WebVTT (`.vtt`)**, **TTML / DFXP (`.ttml`, `.ttml2`, `.dfxp`)**, **ASS / SSA (`.ass`, `.ssa`)**, **SRT (`.srt`)**, **JSON3**, and **XML timedtext** subtitle streams and exports clean, properly timed `.srt` or `.vtt` files with safe cross-platform filenames.

## How to Translate Subtitles to Sinhala or Any of 133 Languages (No API Key)

Select any detected subtitle track, open the **Translate** picker above the download button, search for **Sinhala** (or Tamil, Hindi, Spanish, French, German, Arabic, Japanese, Korean, Chinese, and 120+ more), and click **Download SRT** or **Download VTT**. Only cue text is translated — timestamps, cue order, and inline formatting tags (`<i>`, `<b>`, `<u>`) stay intact, and legacy ALL-CAPS captions are automatically normalized to sentence case before translation.

## How to Clean SDH Subtitles & Fix Timing Sync

Open **Options** in the popup to:

- **Remove SDH tags:** Turn on **Clean SDH** to strip sound-effect brackets (`[music]`, `[clicking]`) and speaker labels (`VERNON:`, `Aunt Petunia:`).
- **Fix subtitle sync:** Adjust timing offset (`−0.5s` / `+0.5s` or custom seconds).
- **Save for legacy players:** Toggle **UTF-8 BOM**, preview cues, copy subtitles to clipboard, or batch-save all visible unencrypted tracks.

## How to Install GetSubtitle in Chrome, Brave, or Edge

1. Download or clone this repository.
2. Open `chrome://extensions` (or `brave://extensions` / `edge://extensions`).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the `GetSubtitle` folder.

## Frequently Asked Questions

### Is GetSubtitle a free Chrome subtitle downloader?
Yes. **GetSubtitle** is open-source (MIT License), free to use, and runs locally inside your browser with zero accounts or API keys.

### Why are some subtitle tracks marked DRM?
Streaming platforms protect certain subtitle streams with DRM. **GetSubtitle** intentionally skips encrypted tracks and only saves unencrypted subtitles already accessible to the browser.

### Does GetSubtitle upload my videos or subtitles to a server?
No. Detection, parsing, formatting, and `.srt`/`.vtt` exports run locally inside your browser. Only when you explicitly enable **Translate** is cue text sent to Google Translate to return the translated lines.

### How can I save subtitles from generic HTML5 video players?
Play any web video that uses **DASH (`.mpd`)**, **HLS (`.m3u8`)**, standalone **`.vtt`/`.srt`/`.ttml`/`.ass`** files, or HTML5 `<track>` elements, then open **GetSubtitle** to extract and download them.

## Project Structure

```text
GetSubtitle/
├── manifest.json          # Chrome Manifest V3 configuration
├── popup/                 # Minimal extension popup UI (HTML / CSS / JS)
├── src/
│   ├── background.js      # MV3 service worker (detection, batch fetch, downloads)
│   ├── content.js         # Isolated-world bridge & player TextTrack observer
│   ├── pageHook.js        # Main-world passive observer for manifests & captions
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
