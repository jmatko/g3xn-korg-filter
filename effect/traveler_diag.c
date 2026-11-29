/* effects/traveler/traveler_diag.c - DIAGNOSTIC kernel (not a filter).
 *
 * Purpose: find out WHICH check in the fail-closed guard prologue trips on the
 * G3Xn (notes/09-no-sound-discovery.md).  Instead of muting the bus on a
 * failed check, this kernel turns each failure into a distinct, quiet tone, so
 * ONE install answers several of note 09's questions.  It never writes
 * instance state and never reads past instance[2] word 11 except the guard
 * word (the same word the real kernel reads).
 *
 *   What you hear                   Meaning
 *   ------------------------------  -------------------------------------------
 *   your clean guitar (passthrough) guard OK, state OK, all coefficients OK.
 *                                   The guard/init/coefficient path is fine, so
 *                                   look at the filter maths next (NaN -> clamp).
 *   LOW buzz   (~2.8 kHz, period 16) guard word != 'WFG1' BUT state words 0..11
 *                                   are all zero: init's memset ran, so the guard
 *                                   WORD (byte 48, one past the declared state)
 *                                   is unreliable on this host.  note 09 cand. 1.
 *   MID whine  (~5.5 kHz, period 8)  guard word != 'WFG1' AND state words 0..11
 *                                   are NOT all zero: init has not run / the
 *                                   instance is not what we think.  cand. 2/3.
 *   HIGH whine (~11 kHz, period 4)   a coefficient (bypass fade or any knob) is
 *                                   outside [0,1] or NaN.  cand. 4.  (Can be heard
 *                                   together with LOW or MID as a chord.)
 *   SILENCE                         this function is not being called at all, or
 *                                   the pedal's audio is latched.  Power-cycle the
 *                                   pedal and try again before concluding.
 *
 * LEVEL: tones are about -20 dBFS each.  TURN YOUR AMP DOWN before you try it.
 *
 * Same C6000 safe-DSP rules as traveler.c: leaf function, no calls, no divide,
 * no stack use beyond what the compiler needs.  Every value written to the bus
 * is a small finite constant, so this cannot latch a NaN.
 */

#include <stdint.h>
#include "sh_params.h"   /* generated into build/ from the manifest */

#define TONE 0.10f

void SH_AUDIO_FN(void **instance, void **ctx)
{
    const float *coef = (const float *)instance[1];
    float *eff        = (float *)ctx[1];
    const uint32_t *st = (const uint32_t *)instance[2];
    int i;

    /* ---- guard: exactly the real kernel's check ------------------------- */
    unsigned guard_bad = 0;
#ifdef SH_STATE_GUARD
    if (st[SH_STATE_GUARD_WORD] != SH_STATE_GUARD)
        guard_bad = 1;
#endif

    /* ---- is the declared state area zeroed (words 0..11 == 0)? ----------
     * The diagnostic never writes state, and init zeroes state_bytes (48 B =
     * 12 words), so on a healthy instance these are all zero. */
    uint32_t any = 0;
    for (i = 0; i < (SH_STATE_BYTES / 4); i++)
        any |= st[i];
    unsigned state_zero = (any == 0);

    /* ---- coefficients: same ranges as the real kernel -------------------- */
    unsigned coef_bad = 0;
    float fade  = coef[SH_COEFF_BYPASS];
    float tCut  = coef[SH_PARAM_CUTOFF];
    float tRes  = coef[SH_PARAM_RES];
    float tSwp  = coef[SH_PARAM_SWEEP];
    float tRate = coef[SH_PARAM_RATE];
    if (!(fade  >= 0.0f && fade  <= 1.0f)) coef_bad = 1;
    if (!(tCut  >= 0.0f && tCut  <= 1.0f)) coef_bad = 1;
    if (!(tRes  >= 0.0f && tRes  <= 1.0f)) coef_bad = 1;
    if (!(tSwp  >= 0.0f && tSwp  <= 1.0f)) coef_bad = 1;
    if (!(tRate >= 0.0f && tRate <= 1.0f)) coef_bad = 1;

    unsigned low  = guard_bad && state_zero;      /* period 16 */
    unsigned mid  = guard_bad && !state_zero;     /* period 8  */
    unsigned high = coef_bad;                     /* period 4  */

    if (!(low || mid || high))
        return;                 /* all checks passed: leave the bus untouched */

    for (i = 0; i < SH_FRAMES; i++) {
        float v = 0.0f;
        if (low)  v += (i & 8) ? -TONE : TONE;
        if (mid)  v += (i & 4) ? -TONE : TONE;
        if (high) v += (i & 2) ? -TONE : TONE;
        eff[i]                  = v;
        eff[i + SH_CH_B_OFFSET] = v;
    }
}
