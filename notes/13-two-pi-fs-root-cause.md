# 13 — Root cause of the silence: TWO_PI_FS 1000× too large (2026-11-29)

The no-sound problem is **solved in the kernel**: one constant was wrong.
Tags: **[HW]** hardware-confirmed · **[SIM]** host-verified · **[REF]**.

## The bug

`effect/traveler.c` had:

```c
#define TWO_PI_FS  0.14247586f   /* 2*pi/44100 : w0 = this * fc */
```

`0.14247586` is `2π/44.1`, **not** `2π/44100`. It is exactly 1000× too large.
(The comment and the code's own downstream range note — "w0 in [0.0028,
1.565] rad" — only make sense with the correct constant, so the intent was
always 2π/44100; the literal was just wrong.)

Correct value: `2π/44100 = 0.00014247586f`.

## Failure chain (reproduced on the host, float32)

1. `w0 = TWO_PI_FS * fc` = 98 rad at the default cutoff (~690 Hz) instead of 0.098 rad.
2. The cos/sin Taylor polynomials (valid for |x| ≲ 1) overflow: `cw ≈ −1.2×10⁹`,
   `sw` clamped to 0.
3. Resulting biquad coefficients: `a1 ≈ 2.5×10⁹`. Pole analysis of
   `z² − a1·z − a2`: **pole at |z| ≈ 2.5×10⁹** → violently unstable.
4. The per-sample feedback `a1·y1` explodes the state every block; outputs
   swing to ±10⁹+ and the mandatory clamp zeroes them: **99.8% of samples
   clamped to 0 → silence**.

This matches every hardware observation:

| observation | explanation |
|---|---|
| no output with Traveler in chain | unstable filter → clamped to 0 |
| TravDiag = clean guitar | TravDiag never runs the biquad, so the overflow never happens; its guard/coeff checks read the same (valid) memory the real kernel reads |
| click on insertion, then silence | the transient at chain change passes, then the unstable state dominates |
| **silence even with the effect OFF** | the crossfade `dry*(1−fade) + wet*fade` mixes in the divergent wet state; on the C6000 the overflow produces NaN/Inf and `NaN × 0 = NaN`, so even fade=0 outputs NaN → clamped to 0. Host repro: all-zero output from block 3 even at fade=0 |
| swapping the slot restores sound | removing the kernel removes the divergent state; the host re-initializes the chain |

## The fix

```c
#define TWO_PI_FS  0.00014247586f   /* 2*pi/44100 */
```

Rebuilt `files/g3xn/XXTRVL.ZD2` (7261 B, CRC `0x723773ee`, pedal flag still
`0x50` on Cutoff). Host verification of the fixed kernel:

- 440 Hz tone, effect ON: **0% clamped samples**, finite, peak 0.57 (input 0.5)
- effect OFF (fade=0): `max|out − dry| = 0` → **exact dry passthrough**
- max resonance (res=100), 100 Hz tone, 10 000 blocks: stable, peak 0.94, no non-finite
- frequency response at default cutoff (~690 Hz, Q≈4.9):
  110 Hz +2.4 dB · 440 Hz +6.9 dB (resonance peak) · 1 kHz +1.8 dB ·
  3 kHz −22.3 dB · 6 kHz −35.5 dB — a proper resonant low-pass

## Why it survived the earlier audits

- The constant's *comment* was right, which reads as "obviously correct" in review.
- The MS Plus build (notes/08) was never heard on hardware, so the instability
  was never observed there either — it is silent on *any* host.
- The offline tests validated the Python reference (`tools/prototype_ms20.py`,
  exact math), not the C constant.

## Test gap to close

Add a host-side C test that compiles `effect/traveler.c` with a stub
`_rcpsp` and asserts: (a) fade=0 ⇒ output bit-identical to input, (b) a
sine tone stays finite and within ±1 for N blocks at default and extreme
knob settings, (c) high-frequency input is attenuated (LPF behaviour). This
test would have caught the 1000× constant immediately. (Not yet committed —
the host harness lives in /tmp/trvtest.)

## What to do on the pedal

1. Install the new `files/g3xn/XXTRVL.ZD2`, power-cycle.
2. Put Traveler in a patch, play: sound should be present with the effect
   off (clean guitar) **and** on (filtered guitar, cutoff ~690 Hz at default).
3. Assign the expression pedal to Cutoff and sweep: the on-screen value and
   the tone should track the pedal (pedal flag verified in this build).
4. If anything is still wrong, the TravDiag decoder (`notes/10`) still
   applies — but with the math fixed, "clean guitar" from TravDiag now has
   the expected companion: a working Traveler.