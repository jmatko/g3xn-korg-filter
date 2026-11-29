# 09 — No-sound discovery (2026-11-29)

Dedicated write-up of why Traveler produces no sound on the G3Xn, for handoff.
Supplements `notes/08-handoff-2026-11-27.md` (the old-kernel silence is explained
there; this note is about the **current** `state_bytes=48` build and the mechanism
by which a failing kernel mutes the **entire chain**).

Claims tagged: **[HW]** confirmed on the user's real G3Xn · **[REF]** read from
reference code / stock files · **[SIM]** sandbox-only · **[?]** unverified/guess.

> **Latest status:** `notes/12-hardware-silent-when-off.md` — the fixed
> (`state_bytes=48`) kernel is *still* silent on the pedal, and stays silent
> even when the effect is switched off. That narrows the cause to a persistent
> per-block guard failure (guard-past-scratch / init-not-run / coeff-out-of-
> range) and rules out a one-time NaN latch. `notes/11` is the sweep/pedal-flag
> fix; `notes/10` + the committed `files/g3xn/XXDIAG.ZD2` are the decoder that
> tells us which check trips.

## TL;DR

- **[HW]** When Traveler is in the chain, the **whole chain goes silent** — not
  just the effect. That matches the kernel's fail-closed guard path exactly.
- **[REF]** The guard, when it fails, writes `0.0f` to both channels of the
  **in-place** effect bus (`ctx[1]`, `eff[0..15]` + `eff[16..31]`) for all 16
  frames and returns. Zeroing an in-place bus mutes everything downstream.
- **[REF]** In the current build the guard word sits at **`state[12]` = byte 48,
  one word past the declared 48-byte state** (`SH_STATE_GUARD_WORD =
  state_bytes // 4`). That placement is **intended** by the stomphacks cleanroom
  scaffold, and is only safe if the host gives each instance at least the
  documented ≥192-byte scratch. That floor is **proven on the MS-70CDR+ only**;
  the G3Xn host assumption is **unverified**.
- **[?]** Exact hardware cause not yet proven. Ranked candidates below.

## The mechanism, step by step **[REF]**

`effect/traveler.c` guard prologue (current committed build):

```c
unsigned ok = 1;
if (((const uint32_t *)instance[2])[SH_STATE_GUARD_WORD] != SH_STATE_GUARD)
    ok = 0;                 /* init has not run (or guard clobbered) */
float fade  = coef[SH_COEFF_BYPASS];
float tCut  = coef[SH_PARAM_CUTOFF];
float tRes  = coef[SH_PARAM_RES];
float tSwp  = coef[SH_PARAM_SWEEP];
float tRate = coef[SH_PARAM_RATE];
if (!(fade  >= 0.0f && fade  <= 1.0f)) ok = 0;
if (!(tCut  >= 0.0f && tCut  <= 1.0f)) ok = 0;
if (!(tRes  >= 0.0f && tRes  <= 1.0f)) ok = 0;
if (!(tSwp  >= 0.0f && tSwp  <= 1.0f)) ok = 0;
if (!(tRate >= 0.0f && tRate <= 1.0f)) ok = 0;

if (!ok) {
    for (i = 0; i < SH_FRAMES; i++) {
        eff[i]                  = 0.0f;
        eff[i + SH_CH_B_OFFSET] = 0.0f;
    }
    return;
}
```

- `SH_STATE_GUARD = 0x57464731u` ('WFG1'), `SH_STATE_GUARD_WORD = 12`,
  `SH_STATE_BYTES = 48` — all from the generated
  `stomphacks/effects/traveler/build/sh_params.h`.
- `SH_FRAMES = 16`, `SH_CH_B_OFFSET = 16`; bus is processed **in place** at
  `ctx[1]`.
- The built ELF actually stores the guard in `_init`:
  `MVKL.S1 0x57464731,A5` / `MVKH.S1 0x57464731,A5` → `STW` at `state[12]`
  (verified in `build/XXTRVL.asm`, comment: "state guard: state[12] =
  0x57464731 ('WFG1')").

So: **any** failed check (guard mismatch, any coefficient out of `[0,1]`, or
NaN) → both channels of the entire 16-frame block are zeroed → total chain
silence while the effect is in the chain. This is **by design** of the
scaffold: `stomphacks/docs/zd2-abi.md` and `docs/building-effects.md` mandate
"write SILENCE rather than forwarding whatever the transitional bus happens to
hold" because a NaN on the bus latches the pedal silent until power cycle. The
hardware-proven `effects/gain/gain.c` reference kernel uses the identical
pattern (guard + fail-closed-to-silence + ±8 clamp).

## The guard-word placement (the main suspect) **[REF] + [?]**

- State words actually used by the kernel: `[0..3]` ch-A biquad, `[4..7]` ch-B
  biquad, `[8]` fc_smooth, `[9]` lfo_phase. Words `[10]`, `[11]` unused.
- Declared state is 48 bytes = words `0..11`. The guard is at word **12** —
  **byte offset 48, i.e. one word past the declared state area.**
- This is **not a bug in our kernel**: it is the scaffold's design.
  `tools/zd2_cleanroom.py` writes the guard at the word at byte offset
  `state_bytes` (i.e. just past the declared state), and
  `tools/zd2_make_effect.py` enforces `state_bytes <= STATE_BYTES_MAX = 192`
  precisely so the guard stays inside the **proven ≥192-byte per-instance
  scratch** the firmware grants. `docs/zd2-abi.md` lists "the real size of the
  state grant above the proven 192-byte floor" as an open question.
- That 192-byte floor was **proven on the MS-70CDR+**. The G3Xn is a different
  host. If the G3Xn's per-instance scratch is exactly `state_bytes` (or
  otherwise smaller/different), the guard read at word 12 returns garbage →
  `ok = 0` on every block → **permanent fail-closed → total chain mute**. That
  fits the observed symptom exactly. **[?]**
- The old build (`state_bytes: 32`, guard at word 8) was silent for a *known,
  different* reason: `fc_smooth` at `state[8]` overwrote the guard after the
  first block (see note 08, "Kernel bugs" §1). That build
  (`XXTRVL_format_test_OLD_KERNEL.ZD2`) is what was on the pedal when the
  no-sound observation was made. The fixed build was **never heard on
  hardware** before this note.

## What should pass at defaults (so it is *not* the obvious cause) **[REF]**

- All five coefficient checks are `[0,1]` range checks; defaults are
  `fade = host crossfade (0..1)`, Cutoff 50 → 0.5, Res 25 → 0.25,
  Sweep 0 → 0.0, Rate 25 → 0.25. All in range at defaults, and the edit
  handler writes `value/max` (0..1) per the scaffold, so even full-scale knob
  values stay in range.
- Coefficients are read into locals once, checked, and only the locals are used
  in the loop — the "fresh read" guard-defeat described in
  `docs/building-effects.md` does not apply.
- The PDL comparison done earlier (note 08 / earlier session) ruled out the
  entry stub, parameter table, bus layout, and expression-pedal binding as the
  mute cause: the file installs, shows in PEDAL with all 4 knobs, and the ELF
  layout matches stock PEDAL effects.

## Ranked candidate causes (none proven) **[?]**

1. **G3Xn per-instance state scratch smaller than assumed** — guard word at
   byte 48 is outside the grant; guard read always fails. *Best fit for the
   symptom.* Test: temporarily move the guard inside the declared state
   (e.g. `state_bytes: 64`, guard word 16, unused words 10–15 free) or read the
   guard from a word ≤ 11, rebuild, install, listen.
2. **`_init` not run / not called on the G3Xn** — guard never written (zeroed
   state ≠ guard). Test: a kernel that ignores the guard entirely (fail-open
   build) — if sound returns, the guard/init path is the cause.
3. **Audio fn called against a different/uninitialized instance or state
   pointer** on the G3Xn (different instance layout than MS Plus).
4. **Coefficient out of range on hardware** (e.g. host writes raw 0..100 or a
   NaN during preview). Test: log/dump is not possible in-kernel, but a
   fail-open variant that only checks the guard isolates this.
5. **NaN/stale-state latch** — a one-time NaN latched the pedal's audio; note
   the docs say the latch persists until power cycle, so "no sound ever" can
   also be a one-time event. A passthrough probe kernel (no state, no guard,
   `eff[i] = eff[i]`) distinguishes "pedal audio is fine, our kernel fails"
   from "pedal audio is latched".

## Suggested next diagnostics (in order)

1. **Passthrough probe kernel**: minimal `SH_AUDIO_FN` that does nothing
   (no guard, no state, no coeff checks). Install, put in chain, listen.
   - Sound → pedal audio path is fine; the failure is inside our kernel's
     guard/init/coefficient path.
   - Silence → pedal-side latch or calling-convention problem; power-cycle and
     retry, then compare `Dll_*` entry stub against `PDL_REV`/`PDL_BITC`.
2. **Fail-open guard build**: same kernel, `ok` forced to 1 (guard check
   removed). Sound → guard/init path is the cause (candidates 1/2). Still
   silent → candidate 3/4/5.
3. **Determine the G3Xn per-instance scratch size**: disassemble a stock
   PEDAL effect's `_init`/audio fn (Capstone, C64x) and see how far past
   `instance[2]` it writes; or check the loader/instance allocator in the
   firmware analysis (note 04).
4. If the scratch turns out to be exactly `state_bytes`, the fix is a
   scaffold-level change (guard placement) — flag it upstream in stomphacks;
   until then keep the guard inside the declared state for G3Xn builds.

## Files
- `effect/traveler.c` (184 lines, current kernel)
- `effect/manifest.g3xn.json` / `effect/manifest.msplus.json` (`state_bytes: 48`)
- `stomphacks/effects/traveler/build/sh_params.h` (generated: guard word 12,
  `SH_STATE_BYTES 48`, coeff slots 5–8)
- `stomphacks/effects/traveler/build/XXTRVL.asm` (guard store verified)
- `stomphacks/effects/gain/gain.c` (hardware-proven reference kernel)
- `stomphacks/docs/zd2-abi.md`, `stomphacks/docs/building-effects.md`
  (fail-closed contract, 192-byte floor, guard design)
- `notes/08-handoff-2026-11-27.md` (old-kernel silence, file-format facts)