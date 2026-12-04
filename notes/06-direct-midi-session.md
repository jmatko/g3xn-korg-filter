# Direct MIDI session — 2026-11-24 (user offline ~8h)

Goal: test FLST_SEQ.ZT2 backup/modification over MIDI, then upload XXTRVL_g3xn.ZD2.
User said: use direct MIDI device access, forget git for now.

## What works from this container
- **RAW device `/dev/snd/midiC3D0`** gives working SEND + RECEIVE (ALSA sequencer
  RECEIVE is broken — 0 events). New tool: **`tools/g3xn_raw.py`**
  (`RawG3Xn`: list / download / upload / status / disk / raw).
  The raw device is EXCLUSIVE — opening it blocks the sequencer connect, so use
  raw for both directions.
- Verified working: **file list (182 files, first = FLST_SEQ.ZT2)**, disk usage,
  file status, open-for-read (`60 20 02` → `60 04 20 ...`).

## Protocol corrections found
1. **read-next** is NOT `60 05 00`. Working triple:
   - `60 05 00` (ack)
   - `60 22 14 2F 60 00 0C 00 04 00 00 00` (read-block request)
   - `60 05 00` → **DATA reply** `60 04 22 01 00 00 04 00 <len u14 @8-9> <pack7 @10..> <crc5>`
   (matches `index.html` downloadFile). Old `tools/g3xn_client.py` used the
   wrong read-next → 0 bytes.
2. **file status** `60 25 00 00 <name>` + `60 05 00` returns `60 03 <5 size bytes>`
   (FLST_SEQ.ZT2 → `60 03 7a 7f 7f 7f 0f`), NOT `60 05 00`. So `index.html`
   `fileExists()` is WRONG for G3Xn → returns false even when the file exists.
   **This is the root cause of the "file not found on pedal: FLST_SEQ.ZT2" errors**
   in the Backup and Manage-effects buttons. Fix: treat `60 03 <size>` as exists,
   or attempt open-for-read and check reply `60 04 20`.

## RESOLVED (2026-12-04): the "degraded state" was a misdiagnosis
The pedal is **healthy**. The earlier "degraded/error state" framing was wrong —
when this was hypothesized, the working scripts (Zoom Effect Manager, mungewell)
still worked, which a degraded pedal would not allow. What actually happened:

1. **`60 24` create is ALWAYS rejected** (`60 03 7a 7f 7f 7f 0f`) — this is NORMAL,
   not a fault. mungewell and Zoom Effect Manager both send it and simply ignore
   the reply (fire-and-forget). It is NOT a gate for uploading.
2. **`60 20 01` open-write is accepted only when the file subsystem is in a clean
   (terminated) state** — i.e. after a `60 09` terminate. On a fresh connection it
   is rejected (`60 03 7f`); after a `60 09` (or after a completed download session
   that ends in close+term) it is ACCEPTED and implicitly creates the file.
   This is the real precondition the working scripts satisfy: mungewell downloads
   FLST_SEQ (open-read → read → close → **term**) right before the .ZD2 upload, and
   that trailing `60 09` is what makes the next open-write succeed.
3. **Write encoding is pack7+crc5** (write block `60 23 40` accepted for pack7,
   rejected/NO-REPLY for raw 8-bit) — confirmed in write_test6.log.
4. The intermittent "PEDAL NOT RESPONDING" (write_test5/7) was the container's
   exclusive raw-MIDI device (`/dev/snd/midiC3D0`) dropping, NOT a degraded pedal.

**Working upload sequence (verified, write_test6):**
```
60 09                      terminate — clean file subsystem (REQUIRED before open-write)
60 20 01 00×8 <name>       open-for-write — creates the file if absent
60 05 00                   ack
60 23 40 00 00 00 00 <len u14> 00 00 00 <pack7> <crc5>   per ≤512 B block
60 05 00                   ack
60 21 40 00 00 00 00       close
60 09                      terminate
```
`60 24` create is NOT needed (always rejected; open-write creates implicitly).
Modifying FLST_SEQ.ZT2 is a SEPARATE step mungewell does AFTER the .ZD2 upload —
it is not a precondition for the upload.

## Next steps (when user is back)
1. **Easiest:** use the Chromebook WebMIDI web tool (`index.html`) — it has
   working send+receive. First fix `fileExists()` (see above) so Backup /
   Manage-effects stop saying "file not found", and add a file-picker trigger
   for the Upload button (the `#uploadfile` input is display:none and the Upload
   button doesn't call `.click()`).
2. OR re-seat the USB cable / power-cycle the pedal, then re-test
   `python3 tools/g3xn_raw.py download FLST_SEQ.ZT2 out.ZT2` and the upload.
3. Disk is ~full (max 3,019,571,208 B; available ≈ 495,000 B). Free space before
   the real upload if the web-tool "manage effects" (uninstall) is used.

## Local effect file (confirmed)
`files/XXTRVL_g3xn.ZD2` — 8017 B, magic ZDLF, group 0x02 (FILTER),
id 0x02001010, name "Traveler". Upload target name: `XXTRVL.ZD2` (12-char limit).