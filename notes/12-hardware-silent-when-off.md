# 12 — Hardware report: still silent on the fixed kernel; silent even when off (2026-11-29)

> **RESOLVED — see `notes/13-two-pi-fs-root-cause.md`.** TravDiag returned
> *clean guitar*, which pointed at the real kernel's biquad math. The bug was
> `TWO_PI_FS` being 1000× too large (`2π/44.1` instead of `2π/44100`), making
> the filter violently unstable (pole |z| ≈ 2.5×10⁹); the output clamp then
> zeroed ~99.8% of samples — including the *bypassed* bus, because the
> divergent wet state contaminates the `dry*(1−fade)+wet*fade` crossfade. The
> "silent even when off" symptom in this note is that mechanism, not a guard
> failure. Fixed constant shipped in `files/g3xn/XXTRVL.ZD2` (CRC 0x723773ee).

New pedal data and what it narrows down. Supersedes the "old kernel"
explanation for the *current* builds (that one, see `notes/08`, explained the
first silent file, not these). Tags: **[HW]** hardware-confirmed · **[REF]**
read from reference/stock files · **[?]** inference.

## What the pedal now shows **[HW]**

Tested: the committed fixed-kernel build (`state_bytes 48`, guard at word 12,
i.e. the `e93c0b2` generation of `files/g3xn/XXTRVL.ZD2`).

1. **Still no output** — the old-kernel guard/state bug is *not* the (whole)
   cause; the fixed kernel is silent too.
2. **Inserting the effect into a patch: a click, then silence.** The click is
   a transient at the moment the chain changes — the effect is genuinely in
   the signal path.
3. **Silence persists with the effect switched OFF in the patch.** Only
   changing the slot to a different (stock) effect restores sound.

## What that implies **[?]**

- **The kernel is being called and is zeroing the bus, every block.** Our
  guard prologue (traveler.c ~lines 71–95) runs *before* the bypass
  crossfade (~line 163): on any failed check it writes `0.0f` to all 16
  samples of both channels and returns, regardless of the bypass/fade
  coefficient. So a kernel whose guard check fails mutes the whole chain
  **even when the effect is off** — exactly the reported behaviour. (Zoom
  pedal-group effects are live-previewed; the bypass is a coefficient, the
  audio function still runs.)
- **Recovery by swapping the slot (without a power cycle) argues against a
  one-time NaN/garbage latch** (note 09 candidate 5): a latched fault would
  not clear when the effect is removed. It points to a *persistent,
  per-block* check failure — candidates 1 (guard word past the granted state
  → reads garbage), 2 (init never ran on this host), or 4 (a coefficient the
  host writes is outside `[0,1]`).
- **The container is fine.** The effect installs, appears in the UI as a
  PEDAL-group effect, and is selectable; the click shows it is wired into the
  chain. A structurally broken container would not present this way.
- **Candidate 4 is now more likely than before:** the `e93c0b2` build sets
  the ELF pedal flag on Cutoff (note 11). A pedal-bound coefficient may be
  written raw by the host (bypassing the edit handler), which could land
  outside `[0,1]` and trip the guard. If the earlier silent build was
  `e93c0b2`, this is a live suspect; if it was `26e93e8` (no pedal flag),
  candidates 1/2 lead.

## Open ambiguity (carried from note 10)

If the G3Xn zeroes per-instance scratch at allocation, then "init never ran"
also presents as all-zero state + missing guard. TravDiag's LOW tone therefore
covers both candidate 1 and candidate 2; the follow-up (guard moved inside the
declared state) is the discriminator.

## Next step (the decoder is now committed)

`files/g3xn/XXDIAG.ZD2` is in the repo (commit `e3bb11d`). Install it with
Effect Manager, **power-cycle**, amp down, put TravDiag in a patch with the
guitar playing, and listen. Decode per the table in `notes/10-diag-kernel.md`:

| heard | means |
|---|---|
| clean guitar | guard/init/coefs OK → suspect the filter math/state writes |
| LOW ~2.8 kHz | guard word unreliable (scratch) **or** init never ran (state all zero) |
| MID ~5.5 kHz | guard bad **and** state nonzero → init not run / wrong instance |
| HIGH ~11 kHz | a coefficient outside `[0,1]` or NaN → split checks; check what the host writes to the pedal-bound Cutoff |
| silence | function not called at all (or pedal audio latched) → compare entry stub/image-info vs stock |

Branches:
- **LOW** → move the guard inside the declared state (scaffold change,
  note 10 "If LOW": optional `guard_word` manifest key, guard to word 11).
- **MID** → compare `_init`/entry against `PDL_REV`/`PDL_BITC`; verify the
  host calls init.
- **HIGH** → stage-2 diag splitting the five coefficient checks; if it is
  Cutoff, find out what range the host writes and make the kernel accept/
  normalise it instead of muting.
- **clean guitar** → the real kernel's math or its state writes are the
  suspect (diag never writes `instance[2]`; the real kernel writes words
  0–9 every block).
- **silence** → entry-stub / image-info diff against stock PEDAL effects.