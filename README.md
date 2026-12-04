# zoom-zt2-web — WebMIDI reimplementation of the mungewell/zoom-zt2 protocol

**Live web UI → [https://jmatko.github.io/zoom-zt2-web/](https://jmatko.github.io/zoom-zt2-web/)**
(open in Chrome/Edge with the pedal connected and WebMIDI access granted)

A browser-based (WebMIDI) reimplementation of
[mungewell/zoom-zt2](https://github.com/mungewell/zoom-zt2) — the Python
script for installing/removing effects on Zoom G-series pedals — plus the
raw-device Python tooling used to reverse-engineer and verify the protocol on
a real **Zoom G3Xn**.

Everything here is about the **protocol and the tools that speak it**:

- `web/zoom_protocol.js` — the protocol library (pack7/unpack7, CRC32, SysEx
  framing, ZD2/ZT2/ZPTC parsers, patch SysEx, the mungewell upload sequence).
  DOM-free UMD: works in the browser and under Node.
- `index.html` (repo root, served at
  <https://jmatko.github.io/zoom-zt2-web/>) — the WebMIDI web UI: connect to
  the pedal from Chrome, list files, download, upload, status/disk,
  effect-sequence (FLST_SEQ.ZT2) backup and install/uninstall.
- `test/protocol_test.js` — offline test suite for the protocol library
  (`node test/protocol_test.js`), with fixtures in `test/fixtures/`.
- `tools/` — raw-device (ALSA) Python clients and the Guitar Lab / Wine /
  Ghidra / strace analysis tooling that produced the protocol findings.
- `notes/` + `RESEARCH_NOTES.md` — the protocol research history.

The **custom effect** this project was built to install (the Traveler
low-pass filter) lives in the companion repo
**[jmatko/traveler-zd2](https://github.com/jmatko/traveler-zd2)**.

## Quick start (web UI)

1. Open <https://jmatko.github.io/zoom-zt2-web/> (or `index.html` from a
   checkout) in Chrome (WebMIDI requires Chrome/Edge; the pedal must be
   connected and visible to the browser — on ChromeOS the G3Xn shows up via
   WebMIDI even though Crostini does not see it).
2. Click **Connect** and grant MIDI access.
3. Use the cards: file list → download → upload → effect manager
   (FLST_SEQ backup / install / uninstall).

The web UI talks the same SysEx the Python tools do:

```
F0 52 00 6E <body> F7
```

with the mungewell file-protocol command set (`60 25`/`60 26` list,
`60 20` open, `60 22` read, `60 23` write block, `60 21` close, `60 09` term,
`60 24` create/delete, `60 29` disk usage) plus the patch commands
(`44` check, `45` upload, `46` download, `64 13` current patch).

## Protocol status

- **Read path: fully verified** on the G3Xn (list, status, disk, data read).
- **Write path: protocol confirmed** against the Guitar Lab binary and
  mungewell's implementation; the live round-trip check is
  `tools/upload_diag.py` (run it with the pedal connected — it uploads two
  scratch files under the two candidate block encodings, reads them back, and
  byte-compares, then cleans up).
- See `notes/07-protocol-verification.md` and `notes/14-effect-manager-gaps.md`
  for the full verified/unverified state.

## Repository layout

```
index.html      WebMIDI UI (served at the repo root by GitHub Pages)
web/            zoom_protocol.js (DOM-free protocol library)
test/           protocol_test.js + fixtures/ (ZT2, ZPTC golden files)
tools/          g3xn_raw.py (raw-device client), upload_diag.py (round-trip
                diagnostic), g3xn_inspect.py, g3xn_upload.py, MIDI
                sniffer/proxy scripts, Guitar Lab binary analysis
notes/          05 webmidi handoff, 06 direct MIDI session, 07 protocol
                verification, 14 effect-manager gaps
RESEARCH_NOTES.md  Guitar Lab / Wine / Ghidra / strace research log
webmidi_probe.cjs  headless-Chromium WebMIDI probe (playwright)
```

## Tests

```sh
node test/protocol_test.js   # offline protocol suite (no pedal needed)
```

## Companion repo

- **[jmatko/traveler-zd2](https://github.com/jmatko/traveler-zd2)** — the
  Traveler ZD2 effect: C6000 kernel, stomphacks manifests, build scripts,
  prebuilt `.ZD2`/`.ZIC`, and the effect's design/hardware-debug notes.