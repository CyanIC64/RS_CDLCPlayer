# Sources of the converter scripts (V2.0.0)

The scripts in `../web/` that open songs are built from these sources. The page itself, `../index.html`, has
no build step.

Since V2.0.0 these are the same sources the desktop Play Song (in the PSARC toolkit) is built from. One switch
tells the two builds apart: `--web` builds the web edition, which opens song packs and charts only, as it has
since V1.2:
- `.feedpak` and `.sloppak` packs (the same format under two names);
- unpacked pack folders and loose arrangement JSON;
- arrangement XML with its audio.

A game archive (`.psarc`) is refused. The web edition carries no code for game archives at all: the
desktop's archive reader and chart decrypter (`psarc.js`, `js/sng.js`, with the game's keys they need) are
not in this repository, and the web build puts `web_stubs/no_game_archives.js` in their place, which
refuses. `node build.mjs` without `--web` (the desktop build) needs those two files and does not build
here.

## Files

| File | Does |
|---|---|
| `worker.entry.js` | the converter as a Web Worker; becomes `web/converter.worker.js` (bundled with ww2ogg, kept as a string so the page can start it from a Blob, also from `file://`) |
| `converter.entry.js` | the same converter for the page itself (fallback when no Worker can start); becomes `web/converter.js` |
| `js/feedpak.js` | a pack (zip) or a pack's own files (unpacked folder, loose arrangement JSON) → the page's payload |
| `js/convert.js` | arrangement XML → payload; lyric line rules and tone read-out shared with `feedpak.js` |
| `js/song.js`, `js/xml.js` | arrangement XML parser and its port of the chart model |
| `js/tones.js` | tone names and tone switches |
| `js/cover.js` | DDS cover art decoder (charting project folders) |
| `js/zip.js` | minimal zip reader (`DecompressionStream`) |
| `web_stubs/no_game_archives.js` | stands in for the desktop's `psarc.js` and `js/sng.js`: every name the converter imports from them, refusing |
| `vendor/` | ww2ogg (BSD-3-Clause) and js-yaml (MIT) |
| `build.mjs` | esbuild bundling |

## Build

```bash
ESBUILD=/path/to/node_modules/esbuild node build.mjs ../web --web
```

`--web` sets `__WEB_EDITION__` (no `.psarc`) and leaves `__ALLOW_OFFICIAL__` unset, so official songs from the
game's store stay refused as well. Without `--web` the build is the desktop one.

The other files in `../web/` are copied as they are: `ww2ogg.bundle.js`, `notes/` (note detection) and `demucs/`
(onnxruntime-web, shared by note detection and the stem separator's worker).
