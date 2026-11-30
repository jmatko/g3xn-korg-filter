/* test/kernel_host_test.c — host-side regression test for effect/traveler.c
 *
 * Compiles the REAL kernel (with a stub _rcpsp) on the host and asserts the
 * properties that the TWO_PI_FS 1000x bug (notes/13) violated. Run:
 *
 *   ./test/run_kernel_test.sh
 *
 * (or: gcc -O2 -o /tmp/ktest test/kernel_host_test.c effect/traveler.c -lm
 *  with the sh_params.h include dir added — the script does this for you.)
 *
 * Checks:
 *   1. effect OFF (fade=0): output bit-identical to the dry input
 *   2. effect ON, default knobs: finite, bounded, no clamping
 *   3. effect ON, extreme knobs (res=100, sweep=100, rate=100): stable for 10k blocks
 *   4. low-pass behaviour: 6 kHz strongly attenuated vs 110 Hz at default cutoff
 */
#include <stdio.h>
#include <math.h>
#include "sh_params.h"

void Fx_SFX_Traveler(void **instance, void **ctx);

/* host stand-in for the C6000 RCPSP.S1 hardware reciprocal */
float _rcpsp(float x){ return 1.0f/x; }

#define MAXERR "test failure"
static int failures = 0;
#define CHECK(cond, msg) do { \
    if (cond) printf("  PASS: %s\n", msg); \
    else { printf("  FAIL: %s\n", msg); failures++; } \
} while (0)

static void reset(float *coeff, float *state, float *bus,
                  void **instance, void **ctx, float fade,
                  float cut, float res, float swp, float rate)
{
    coeff[0] = fade;
    coeff[SH_PARAM_CUTOFF] = cut;
    coeff[SH_PARAM_RES]    = res;
    coeff[SH_PARAM_SWEEP]  = swp;
    coeff[SH_PARAM_RATE]   = rate;
    for (int i = 0; i < 16; i++) state[i] = 0.0f;
    ((unsigned int *)state)[SH_STATE_GUARD_WORD] = SH_STATE_GUARD;
    void *inst[3] = { 0, coeff, state };
    void *c[9]    = { 0, bus, 0, 0, 0, 0, 0, 0, 0 };
    for (int i = 0; i < 3; i++)  instance[i] = inst[i];
    for (int i = 0; i < 9; i++)  ctx[i]      = c[i];
}

static void feed_tone(float *bus, float freq, long sample)
{
    for (int i = 0; i < SH_FRAMES; i++) {
        double t = (sample + i) / 44100.0;
        float s = 0.5f * (float)sin(2.0 * M_PI * freq * t);
        bus[i] = s;
        bus[i + SH_CH_B_OFFSET] = s;
    }
}

int main(void)
{
    float coeff[9] = {0};
    float state[16];
    float bus[32];
    void *instance[3], *ctx[9];

    printf("== 1. effect OFF (fade=0) must be exact dry passthrough ==\n");
    {
        long sample = 0;
        float maxdiff = 0.0f; int nan = 0;
        reset(coeff, state, bus, instance, ctx, 0.0f, 0.5f, 0.25f, 0.0f, 0.25f);
        for (int blk = 0; blk < 1000; blk++) {
            feed_tone(bus, 440.0f, sample); sample += SH_FRAMES;
            Fx_SFX_Traveler(instance, ctx);
            for (int i = 0; i < SH_FRAMES; i++) {
                double t = (sample - SH_FRAMES + i) / 44100.0;
                float dry = 0.5f * (float)sin(2.0 * M_PI * 440.0 * t);
                for (int c = 0; c < 2; c++) {
                    float v = bus[c * SH_CH_B_OFFSET + i];
                    if (!isfinite(v)) nan++;
                    float d = fabsf(v - dry);
                    if (d > maxdiff) maxdiff = d;
                }
            }
        }
        CHECK(nan == 0, "no non-finite samples when off");
        CHECK(maxdiff < 1e-6f, "output bit-identical to dry when off");
    }

    printf("== 2. effect ON, default knobs: finite and bounded ==\n");
    {
        long sample = 0;
        float peak = 0.0f; int nan = 0;
        reset(coeff, state, bus, instance, ctx, 1.0f, 0.5f, 0.25f, 0.0f, 0.25f);
        for (int blk = 0; blk < 4000; blk++) {
            feed_tone(bus, 440.0f, sample); sample += SH_FRAMES;
            Fx_SFX_Traveler(instance, ctx);
            for (int i = 0; i < 2 * SH_FRAMES; i++) {
                if (!isfinite(bus[i])) nan++;
                if (fabsf(bus[i]) > peak) peak = fabsf(bus[i]);
            }
        }
        CHECK(nan == 0, "no non-finite samples when on");
        CHECK(peak < 8.0f, "output bounded (no clamp saturation)");
        CHECK(peak > 0.05f, "output is not silent");
    }

    printf("== 3. extreme knobs (res=100, sweep=100, rate=100): stable ==\n");
    {
        long sample = 0;
        float peak = 0.0f; int nan = 0;
        reset(coeff, state, bus, instance, ctx, 1.0f, 0.5f, 1.0f, 1.0f, 1.0f);
        for (int blk = 0; blk < 10000; blk++) {
            feed_tone(bus, 100.0f, sample); sample += SH_FRAMES;
            Fx_SFX_Traveler(instance, ctx);
            for (int i = 0; i < 2 * SH_FRAMES; i++) {
                if (!isfinite(bus[i])) nan++;
                if (fabsf(bus[i]) > peak) peak = fabsf(bus[i]);
            }
        }
        CHECK(nan == 0, "no non-finite samples at extremes");
        CHECK(peak < 8.0f, "output bounded at extremes");
    }

    printf("== 4. low-pass behaviour at cut=0.5 (~376 Hz on the shaped curve) ==\n");
    {
        float rms_lo = 0.0f, rms_hi = 0.0f; int nb = 0;
        for (float freq = 110.0f; freq <= 6000.0f + 1.0f; freq += 5890.0f) {
            reset(coeff, state, bus, instance, ctx, 1.0f, 0.5f, 0.25f, 0.0f, 0.25f);
            long sample = 0;
            for (int blk = 0; blk < 2000; blk++) {
                feed_tone(bus, freq, sample); sample += SH_FRAMES;
                Fx_SFX_Traveler(instance, ctx);
                if (blk > 1500) {
                    float s = 0.0f;
                    for (int i = 0; i < 2 * SH_FRAMES; i++) s += bus[i] * bus[i];
                    if (freq < 1000.0f) rms_lo += sqrtf(s / (2.0f * SH_FRAMES));
                    else                 rms_hi += sqrtf(s / (2.0f * SH_FRAMES));
                    nb++;
                }
            }
        }
        rms_lo /= nb / 2; rms_hi /= nb - nb / 2;
        printf("  rms 110 Hz = %.3f, 6 kHz = %.3f\n", rms_lo, rms_hi);
        CHECK(rms_lo > 0.1f, "low frequency passes");
        CHECK(rms_hi < 0.15f * rms_lo, "high frequency strongly attenuated");
    }

    printf(failures == 0 ? "ALL TESTS PASSED\n" : "%d TEST(S) FAILED\n", failures);
    return failures == 0 ? 0 : 1;
}