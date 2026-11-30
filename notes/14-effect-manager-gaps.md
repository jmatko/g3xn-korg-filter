# 14 — Effect manager: zoom-zt2 gap analysis (2026-11-29)

Goal: re-implement mungewell/zoom-zt2 (MIT) as a **Web MIDI** effect manager for
the G3Xn, in `web/`. Focus is the **file-format layer** (ZT2 / ZD2 / ZPTC) and
offline-testable pure JS — *not* the live write path (pedal not connected).

## mungewell/zoom-zt2 feature inventory

| Feature | mungewell | web/verify.html (today) | JS needed |
|---|---|---|---|
| File list (wild) | `60 25`/`60 26` | ✅ read-verified | none |
| File exists | `60 25 00 00` | ✅ read-verified | none |
| File download | `60 20 02`…`60 22`…`60 21` | ✅ read-verified (pack7) | none |
| File upload | `60 24` create, `60 20 01`, `60 23` blocks | ⚠️ built, **unverified** on G3Xn | none (reuse) |
| File delete | `60 24` (same hdr) | ⚠️ built, unverified | none |
| Disk usage | `60 29` (u32le) | ✅ read-verified | none |
| **Patch check** | `44` → count/psize/bsize | ❌ none | `patchCheckReply()` |
| **Patch download** | `46 00 00 <bank><loc>` → `47` | ❌ none | `patchDownloadBody()`, `parsePatchReply()` |
| **Patch upload** | `45 00 00 <bank><loc> <len> <pack7> <crc5>` | ❌ none | `patchUploadBody()` |
| **Patch current** | `64 13` → `64 12 01 <Midi2u> <data>` | ❌ none | `parseCurrentPatch()` |
| **ZPTC parse** | construct EDTB/PPRM/NAME | ❌ none | `parseZptc()` |
| **ZPTC build** | (broken in mungewell) | ❌ none | `buildZptc()` (optional) |
| **Midi2u codec** | 16-bit 7-bit-stuff | ❌ none | `midi2uEncode/Decode()` |
| **ZD2 full sections** | ICON/TXJ1/TXE1/INFO(dsp)/INF2/CCOE/DATA/PRMJ/PRME | header only | `parseZd2()` |
| **ZT2 toggle** | flip installed 0↔1 | ❌ (add hardcodes 1) | `zt2ToggleEffect()` |
| **ZT2 add w/ installed** | installed param | hardcodes 1 | `zt2AddEffect(installed)` |
| ZIC/ZIR bundle on upload | ✅ | ❌ | optional |
| Install/remove orchestration | GUI flow | partial | `installEffect()` helper |

## Confirmed this session (cross-validated against mungewell's own parser)

- **ZT2 parse→rebuild is byte-for-byte identical** on all three real fixtures
  (G3_G5 219 fx, G1 208 fx, EMPTY). `ZT2_SIZE=8502` is canonical.
- **ZPTC byte layout confirmed**: hand-built v1+v2 patches round-trip through
  mungewell's `decode_preset.py` parser with every bitfield matching. Fixtures in
  `test/fixtures/SYNTH_v1.ZPTC`, `SYNTH_v2.ZPTC`, golden values in
  `test/fixtures/SYNTH_expected.json`.
- **ZPTC `length` field = FULL file size** (v1=169, v2=198), not size−4.
- mungewell's ZPTC *build* is broken (its own comment says so); only the **parse**
  is reliable. So we port the parse, and build our own builder for completeness.

## What to build (zt2-build) — in `web/zoom_protocol.js` (pure)

1. **ZT2**: `zt2AddEffect(z, {…, installed})` (honor installed); `zt2ToggleEffect(z, filename)`.
2. **ZD2**: `parseZd2(data)` — full section walk (ICON, TXJ1, TXE1, INFO+dspload,
   INF2, CCOE, DATA, PRMJ, PRME, 16-B trailer). Keep `parseZd2Header` for compat.
3. **ZPTC**: `parseZptc(data)` (EDTB 24-B byte-reversed bitfields, PPRM/PRM2, NAME
   for v2), `midi2uEncode/Decode`, patch SysEx builders/parsers (`44`,`45`,`46`,`64 13`).
4. **UI**: extend `web/verify.html` (or new page) — patch backup/restore, ZD2+ZIC
   install, FLST_SEQ add/toggle/remove. Write path = mungewell's exact sequence,
   clearly flagged **unverified on G3Xn**.

## Install / remove flow (mungewell, exact)

**Install** (per .ZD2 file, CLI `--install` / GUI Install):
  1. `--includezir`? if `<base>.ZIR` exists locally: `file_check(name)` → if absent,
     `file_upload` it, `file_close`.
  2. `--includezic`? if `<base>.ZIC` exists locally: `file_check` → if absent, `file_upload`, `file_close`.
  3. `file_check(<base>.ZD2)` → if absent, `file_upload` the ZD2, `file_close`.
  4. `add_effect_from_filename(FLST_SEQ_data, name)` = parse ZD2 → `add_effect(tail, version, id)`
     → append entry to FLST_SEQ (dedupe by filename first).
  After all files: `file_check("FLST_SEQ.ZT2"); file_upload("FLST_SEQ.ZT2", data); file_close`.

**Remove** (per .ZD2, `--uninstall`):
  1. `remove_effect(FLST_SEQ_data, name)` = drop entry by filename (rebuild ZT2).
  2. `file_check(name)` → if present, `file_delete(name)` (uses the `60 24` header, same as create).
  3. `file_check(<base>.ZIC)` → `file_delete`; same for `.ZIR`.
  After: re-upload FLST_SEQ.ZT2.

**ZT2 entry** (26 B): filename(12) + `00` + version(4) + `00` + installed(1) + id u32le + `00 00 00`.
  - `installed` byte: 1 = active; 0 = "Guitar Lab additional effects" (present but hidden from FX list).
  - mungewell enforces `id >> 24 == group`. add/remove dedupe by filename; toggle flips installed 1↔0.
  - Group enum: 1 DYN, 2 FILTER, 3 DRIVE, 4 AMP, 5 CAB, 6 MOD, 7 SFX, 8 DELAY, 9 REVERB,
    11 PEDAL, 20 AG_MODEL, 29 ACOUSTIC, 30 RHYTHM, 31 LOOPER.

## ZIC / ZIR bytes (exact)
- **ZIC** = opaque icon blob, **2600 bytes**, magic `5a 42 4d 50` = **"ZBMP"** (Zoom BMP).
  Header: `ZBMP` + `18 00 00 00` (24) + `48 00 61 00 66 00 80 00 …`. mungewell **never parses it** —
  pure upload/download of the whole blob. Our G3Xn and MS Plus XXTRVL.ZIC are byte-identical (2600 B);
  mungewell BLANK.ZIC is the same size with grey (0xe0) pixels instead of the icon.
- **ZIR** = impulse response (cabinet IR). Also an **opaque blob**, uploaded/downloaded whole, never
  parsed by mungewell. No local sample; size is effect-specific. Same upload path as ZIC/ZD2.
- All three (ZD2, ZIC, ZIR) travel through the identical `file_upload` primitive.

## Upload vs overwrite — they are the SAME on the wire
- `file_upload(name, data)` is ALWAYS: `60 24 <name\0>` (create) → `60 20 01 00×8 <name\0>` (open-write)
  → `60 05 00` ack → per ≤512 B block `60 23 40 00 00 00 00 <len u14> 00 00 00 <pack7> <crc5>` + `60 05 00`
  → `60 21 40 00 00 00 00` (close) → `60 09` (term). **There is no separate "overwrite" command.**
- The only difference is **policy**: the GUI calls `file_check(name)` first and **skips** the upload if
  the file already exists (so it never clobbers by default). To overwrite you simply call `file_upload`
  again — the `60 24` create recreates/truncates. So upload == overwrite byte-for-byte.
- **crc5 on the wire = INVERTED CRC-32** (`binascii.crc32(block) ^ 0xFFFFFFFF`), 7-bit low-first.
  Matches our verified read check `(stored ^ 0xFFFFFFFF) === crc32(raw)`. `checksum5()` now emits this.

## G3Xn vs mungewell protocol deltas (zt2-writepath, pedal connected)
- **file_check reply differs**: mungewell sends `60 25 00 00 <name>` then `60 05 00` then `60 27`, and
  reads existence from the `60 05` reply (last 5 bytes all-zero = exists). G3Xn-verified behavior:
  the `60 25` reply itself carries status — `60 04`=exists / `60 03`=missing. Use the G3Xn form.
- **`60 24` create** previously rejected on G3Xn (`60 03 7a 7f 7f 7f 0f` = u35 −6) — but the pedal was
  disconnected then, so "create rejected" vs "not connected" is unresolved. Retest power-fresh.
- **disk_usage**: mungewell decodes max/avail as 128-based u35; our verified G3Xn decode is u32le
  (`fromU35`). Use u32le.

## Open conflicts (resolve only when pedal is connected — zt2-writepath)
- Read data format: pack7 (verified, used by working reads) vs notes/07 "raw 8-bit".
- Write path: `60 24` create previously rejected (pedal was disconnected).
- FLST_SEQ reported size 16,950 B vs 8,502 B content.