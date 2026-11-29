# 10 — Diagnostic kernel for the no-sound problem (2026-11-29)

Companion to `notes/09-no-sound-discovery.md`. Note 09 proposes three sequential
experiments (passthrough → fail-open → scratch size). This note replaces the
first two with **one install** that reports which check trips, by turning each
failure into a distinct quiet tone instead of zeroing the bus.

Tags: **[HW]** hardware-confirmed · **[REF]** read from reference/stock files ·
**[SIM]** sandbox only · **[?]** unverified.

## What to do

1. Turn the amp **down**. The tones are about -20 dBFS each.
2. `ZOOM_TI_CGT=/path/to/ti-cgt-c6000 ./build_diag.sh`
   → `files/g3xn/XXDIAG.ZD2` (effect name `TravDiag`, id `0x0b001011`, installs next
   to Traveler under PEDAL). It is converted with the **same** settings as the
   shipped Traveler build (no ELF pedal bit), so the kernel is the only variable.
3. Install with Effect Manager, **power-cycle the pedal**, put TravDiag in a patch
   with your guitar playing, turn it on, listen.

## Decoder

| You hear | Meaning | Next step |
|---|---|---|
| Your clean guitar, unchanged | Guard OK, state OK, all coefficients in range. The guard/init/coefficient path is fine. | The real kernel's *maths* is the suspect (NaN → output clamp → 0). Build a stage-2 diag with the real filter + failure tones. |
| **LOW** buzz, ~2.8 kHz (period 16) | Guard word ≠ `WFG1` **but state words 0..11 are all zero** → init's `memset` ran, so the guard *word* (byte 48, one past the declared state) is unreliable on this host. Note 09 candidate 1. | Move the guard inside the declared state (scaffold change, below), rebuild. |
| **MID** whine, ~5.5 kHz (period 8) | Guard ≠ `WFG1` **and state words 0..11 not all zero** → init has not run, or `instance[2]` is not what we think. Candidates 2/3. | Compare `_init`/entry against `PDL_REV`/`PDL_BITC`; check that the host calls init at all. |
| **HIGH** whine, ~11 kHz (period 4) | A coefficient (bypass fade or any knob) is outside [0,1] or NaN. Candidate 4. May sound as a chord with LOW or MID. | Split the coefficient checks (a stage-2 build) to see which one; see "pedal bit" below. |
| **Silence** | The audio function is not being called, or the pedal's audio is latched. | Power-cycle and retry; then compare the `Dll_*` entry stub / image info against stock. |

The block is 16 samples (one buffer), so only periods 16 / 8 / 4 fit; hence three
tones. **[SIM]** `traveler_diag.c` was compiled on the host against a stub
`sh_params.h` and every case above produced exactly the stated output
(passthrough leaves the bus bit-identical; each tone is finite and ≤ 0.1 per
tone, so it cannot latch a NaN).

## If LOW: the scaffold change (not made yet)

`stomphacks` writes the guard at state word `state_bytes // 4`, i.e. one word
**past** the declared state, in three places:
`tools/zd2_cleanroom.py` (~line 183, `STW … *+A1[{sb // 4}]`),
`tools/zd2_make_effect.py` (~line 1060, `#define SH_STATE_GUARD_WORD`), and the
build-time landmark verifier (~lines 1765-1777). A new optional manifest key
(e.g. `guard_word`, default `state_bytes // 4`) that all three honour would let
Traveler put the guard at word 11 (words 10-11 are unused) and so stay inside the
declared 48 bytes. Do it in the local `stomphacks` checkout and flag it upstream.
The MS Plus build is unaffected (proven ≥192-byte scratch there).

## Other findings from this session (all **[REF]** unless noted)

- **The `.const` parameter table is the same format as stock.** Same 56-byte
  rows (name[12], max, default, max2, 0, edit-handler ptr, 0×4, flags, 0), same
  `OnOff` row at +0x00 and image-info row at +0x38 (init ptr at word 7, audio ptr
  at word 8), same relocations. So the table format is *not* a G3Xn mismatch.
- **Pedal binding is a flag in the ELF table.** Word 12 of a parameter row is
  `0x50` for the pedal parameter and `0x00/0x10/0x16` for others, in **both**
  stock files (PDL_BITC `SMPL`; PDL_REV `InLvl`; 8 parameters, 2 effects, fully
  consistent with bit `0x40` = pedal). Traveler's rows are `0x10/0x10/0x10/0x16`,
  so the expression pedal is **not** bound to Cutoff yet.
  `tools/to_g3xn_format.py --elf-pedal-flag` sets it. It is **opt-in** on
  purpose: a pedal-bound coefficient may be written raw (not via the edit
  handler), which could itself push the `[0,1]` checks out of range. Enable it
  only after the silence is resolved, then re-test.
- **Target bits.** Stock G3Xn effects carry `0x07` (a few `0x05`, some `0x01`).
  Consistent with a per-model bitmask (g5n / g3n / g3xn); `0x07` is correct for a
  small effect that must run on all three. **[?]** (bit-to-model mapping inferred.)
- **`tools/to_g3xn_format.py` is now idempotent.** Re-converting an
  already-converted file used to flip the *second* parameter's `"pedal"` flag
  (the "first `false`" search skipped the already-`true` first one). It now sets
  the first `"pedal"` value and touches nothing else; converting the committed
  binary reproduces it byte for byte. `build.sh` converts once from the raw build,
  so shipped output was not affected.
- A fixed-kernel binary was already in the repo (`36bee34`) and the
  sandbox-made file that first showed "silent" was the old kernel; see note 08.

## Files
- `effect/traveler_diag.c`, `effect/manifest.g3xn.diag.json`, `build_diag.sh`
- `tools/to_g3xn_format.py` (idempotent; `--elf-pedal-flag` opt-in)
