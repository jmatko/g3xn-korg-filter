# 11 — Expression-pedal sweep: the missing ELF pedal flag (2026-11-29)

Why the Traveler sweep did nothing, and the fix that makes it work.
Companion to `notes/09-no-sound-discovery.md` and `notes/10-diag-kernel.md`.
Tags: **[HW]** hardware-confirmed · **[REF]** read from reference/stock files ·
**[SIM]** sandbox only · **[?]** unverified.

## Root cause **[REF]**

The expression pedal is bound to a parameter by a **flag bit in the ELF
`.const` parameter table**, not by the `PRMJ`/`PRME` JSON and not by the
manifest. In a 56-byte parameter row, word 12 (offset +48) carries it:

| source | pedal param flags | other params |
|---|---|---|
| stock `PDL_BITC` (SMPL) | `0x50` | `0x00/0x10/0x16` |
| stock `PDL_REV` (InLvl) | `0x50` | `0x00/0x10/0x16` |
| Traveler (before) | — | `0x10/0x10/0x10/0x16` (Cutoff/Res/Sweep/Rate) |

Bit `0x40` = "this parameter is the expression-pedal parameter". Traveler's
Cutoff row was `0x10`, i.e. **no pedal bit**, so the host had nothing to bind
the expression pedal to — no amount of pedal movement could move Cutoff. The
`"pedal":true` text flag in `PRMJ`/`PRME` (which `to_g3xn_format.py` already
sets) is what stock files carry *alongside* the ELF bit; it is not sufficient
by itself for the sweep.

## The fix **[SIM] build verified; [?] not yet heard**

`tools/to_g3xn_format.py --elf-pedal-flag` sets bit `0x40` in word 12 of the
first parameter's `.const` row (Cutoff). `build.sh` now passes it by default
for the G3Xn variant, so `./build.sh` produces a sweep-capable
`files/g3xn/XXTRVL.ZD2`:

- Cutoff row: `0x10 -> 0x50` (exactly the stock value)
- Res/Sweep/Rate rows: unchanged (`0x10/0x10/0x16`)
- G3Xn file: 7261 B, CRC `0x9ac5e8ff`; MS Plus variant untouched (no pedal)
- Re-verified in the final binary: Cutoff `0x50`, others as before

## Interaction with the no-sound issue (important)

This flag **changes how the host writes the Cutoff coefficient**: a
pedal-bound coefficient is updated by the pedal position, possibly written raw
rather than through the generated edit handler. If the host writes a value
outside `[0,1]` (or NaN) into `coef[SH_PARAM_CUTOFF]`, the fail-closed guard
(`notes/09`) mutes the **entire chain**. Two consequences:

1. **Do not enable this flag to chase the silence** — it can make the mute
   *worse*, not better. The guard path must be proven healthy first
   (`notes/10` TravDiag decoder).
2. **Conversely, the silence itself could be a coefficient-range failure**
   (note 09 candidate 4). If the TravDiag HIGH tone (~11 kHz) is heard, the
   next step is to find out what values the host actually writes into a
   pedal-bound coefficient, and make the kernel's check match (e.g. accept
   `[0, 100]` and normalise, or clamp).

So: silence first, sweep second. This note's change is safe to ship either
way — without a working guard path, the worst case is the same mute we
already have; with a healthy guard path, the sweep works.

## What to verify on the pedal **[HW] pending**

1. Install the new `files/g3xn/XXTRVL.ZD2` (Effect Manager), power-cycle.
2. In a patch, assign the expression pedal to **Cutoff** (the pedal parameter
   is now the first parameter).
3. Move the pedal: Cutoff should sweep 60 Hz → 8 kHz (log), and the on-screen
   Cutoff value should follow the pedal.
4. If the value tracks but the tone doesn't change, the kernel math/LFO is the
   suspect; if the value doesn't track, the flag is not enough and the host
   binding lives elsewhere (compare the full `PDL_BITC` parameter table
   against ours, including the image-info row).

## Files
- `build.sh` (G3Xn convert line now passes `--elf-pedal-flag`)
- `tools/to_g3xn_format.py` (`--elf-pedal-flag`, added in the diag commit)
- `files/g3xn/XXTRVL.ZD2` (rebuilt, Cutoff row `0x50`)