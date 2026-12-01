#!/usr/bin/env python3
"""
upload_diag.py — LIVE upload diagnostic for the G3Xn (run with pedal connected).

Purpose: resolve the three open write-path questions from notes/14:
  Q1. Does `60 24` create work power-fresh? (previously rejected, but the
      pedal was disconnected at the time.)
  Q2. Write-block data encoding: pack7+crc5 (mungewell/Guitar Lab) or raw 8-bit?
  Q3. FLST_SEQ reported 16,950 B vs 8,502 B content (u35 vs u32le size field).

Method: round-trip. Upload a small scratch payload under each candidate
encoding, read it back with the verified download path, byte-compare.
The encoding that round-trips byte-identically is the correct one.

Safety:
  * Only creates/deletes scratch files WRTST_P7.ZD2 / WRTST_R8.ZD2.
  * Reads (never writes) FLST_SEQ.ZT2 for the size-field check.
  * Idempotent: deletes any leftover scratch file before each test.
  * Every SysEx request/reply is logged to upload_diag.log.

Usage:
  python3 tools/upload_diag.py            # full diagnostic
  python3 tools/upload_diag.py --no-delete  # skip the delete step (investigate)

Exit code: 0 = at least one encoding round-tripped; 1 = none.
"""
import sys, os, time, struct, random

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from g3xn_raw import RawG3Xn, hexdump, u14, pack7, unpack7, crc5, download

LOGPATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "upload_diag.log")
LOG = []

def log(msg):
    line = f"[{time.strftime('%H:%M:%S')}] {msg}"
    print(line, flush=True)
    LOG.append(line)

def save_log():
    with open(LOGPATH, "w") as f:
        f.write("\n".join(LOG) + "\n")
    print(f"\nLog saved to {LOGPATH}")

def u35(b):
    """128-based u35 (mungewell): sum b[i] << (7*i)."""
    v = 0
    for i, x in enumerate(b[:5]):
        v += x << (7 * i)
    return v

def status(g, name):
    """Return (exists, size_u32le, size_u35, raw_reply) for a file name."""
    nb = name.encode() + b"\x00"
    r = g.request(bytes([0x60, 0x25, 0x00, 0x00]) + nb, 2.5)
    if not r:
        return (None, None, None, None)
    log(f"    status {name}: {hexdump(r, 40)}")
    if r[0] != 0x60:
        return (None, None, None, r)
    if r[1] == 0x04:
        exists = True
    elif r[1] == 0x03:
        exists = False
    else:
        exists = None
    su32 = su35 = None
    if len(r) >= 30 and exists is not None:
        su32 = int.from_bytes(r[26:30], "little")
        su35 = u35(r[26:31])
    return (exists, su32, su35, r)

def delete_file(g, name):
    """Delete = `60 24` create header (mungewell file_delete). Returns reply."""
    g.send(bytes([0x60, 0x24]) + name.encode() + b"\x00")
    r = g.read_reply(2.5)
    log(f"    delete {name}: {hexdump(r, 40) if r else 'no reply'}")
    return r

def make_payload(enc_name, n=2000):
    """Deterministic-ish payload with a self-describing header."""
    rng = random.Random(time.time_ns())
    hdr = f"WRTST|{enc_name}|{time.strftime('%Y%m%d-%H%M%S')}|".encode()
    body = bytes(rng.getrandbits(8) for _ in range(n - len(hdr)))
    return hdr + body

def upload_candidate(g, name, data, enc_name):
    """Run the mungewell upload sequence with the given data encoding.
    Returns True if every step was accepted (60 04)."""
    ok = True
    nb = name.encode() + b"\x00"

    log(f"  [1] create 60 24 {name}")
    g.send(bytes([0x60, 0x24]) + nb)
    r = g.read_reply(2.5)
    log(f"      reply: {hexdump(r, 40) if r else 'NO REPLY'}")
    if not (r and len(r) >= 3 and r[1] == 0x04):
        log("      *** CREATE REJECTED ***")
        return False
    time.sleep(0.4)

    log(f"  [2] open-write 60 20 01")
    g.send(bytes([0x60, 0x20, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]) + nb)
    r = g.read_reply(2.5)
    log(f"      reply: {hexdump(r, 40) if r else 'NO REPLY'}")
    if not (r and len(r) >= 3 and r[1] == 0x04):
        log("      *** OPEN-WRITE REJECTED ***")
        return False
    time.sleep(0.4)

    log(f"  [3] ack 60 05 00")
    g.send(bytes([0x60, 0x05, 0x00]))
    r = g.read_reply(2.5)
    log(f"      reply: {hexdump(r, 40) if r else 'NO REPLY'}")
    time.sleep(0.4)

    log(f"  [4] data blocks ({enc_name}, {len(data)} B total)")
    BLOCK = 512
    for off in range(0, len(data), BLOCK):
        chunk = data[off:off + BLOCK]
        if enc_name == "pack7":
            payload = pack7(chunk) + crc5(chunk)
        else:  # raw8
            payload = chunk
        body = (bytes([0x60, 0x23, 0x40, 0x00, 0x00, 0x00, 0x00])
                + u14(len(chunk)) + bytes([0x00, 0x00, 0x00]) + payload)
        g.send(body)
        r = g.read_reply(2.5)
        good = bool(r and len(r) >= 3 and r[1] == 0x04)
        if off < 1024 or not good:
            log(f"      block {off//BLOCK}: {hexdump(r, 30) if r else 'NO REPLY'}"
                + ("" if good else "  *** REJECTED ***"))
        if not good:
            ok = False
            break
        g.send(bytes([0x60, 0x05, 0x00]))
        g.read_reply(2.5)
        time.sleep(0.25)

    log(f"  [5] close 60 21 40 + term 60 09")
    g.send(bytes([0x60, 0x21, 0x40, 0x00, 0x00, 0x00, 0x00]))
    r = g.read_reply(2.5)
    log(f"      close: {hexdump(r, 30) if r else 'NO REPLY'}")
    g.send(bytes([0x60, 0x09]))
    r = g.read_reply(2.5)
    log(f"      term:  {hexdump(r, 30) if r else 'NO REPLY'}")
    return ok

def roundtrip(g, name, enc_name, do_delete=True):
    """Full round-trip for one candidate encoding. Returns True on byte-identical readback."""
    log(f"\n=== CANDIDATE: {name}  encoding={enc_name} ===")

    # Clean slate: remove any leftover from a previous run.
    ex, _, _, _ = status(g, name)
    if ex is True:
        log("  [0] leftover file present — deleting first")
        delete_file(g, name)
        time.sleep(0.5)

    data = make_payload(enc_name)
    if not upload_candidate(g, name, data, enc_name):
        log("  -> upload sequence failed; skipping readback")
        return False
    time.sleep(0.5)

    log(f"  [6] post-upload status")
    exists, su32, su35, _ = status(g, name)
    if exists is not True:
        log("  -> file NOT present after upload")
        return False
    log(f"  -> size fields: u32le={su32}  u35={su35}  expected={len(data)}")

    log(f"  [7] readback + byte compare")
    out = LOGPATH + f".{enc_name}.bin"
    n = download(g, name, out, verbose=False)
    got = open(out, "rb").read() if os.path.exists(out) else b""
    os.path.exists(out) and os.remove(out)
    if len(got) != len(data):
        log(f"  -> length mismatch: got {len(got)} vs {len(data)}")
        return False
    if got == data:
        log("  *** BYTE-IDENTICAL ROUND TRIP — THIS ENCODING IS CORRECT ***")
        return True
    for i in range(min(len(got), len(data))):
        if got[i] != data[i]:
            log(f"  -> first diff at byte {i}: sent {data[i]:02x} got {got[i]:02x}")
            break
    # Cross-decode: maybe the pedal stored pack7 but our readback assumed raw (or vice versa)
    alt = unpack7(got) if enc_name == "raw8" else None
    if alt is not None and alt[:len(data)] == data[:len(alt)] and len(alt) >= len(data):
        log("  (note: readback unpack7 matches — read path is pack7, write was raw)")
    return False

def main():
    do_delete = "--no-delete" not in sys.argv
    log("=== G3Xn live upload diagnostic ===")

    try:
        g = RawG3Xn()
    except OSError as e:
        log(f"CANNOT OPEN MIDI DEVICE: {e}")
        log("Connect the G3Xn first (raw device /dev/snd/midiC3D0), then re-run.")
        save_log()
        return 2
    try:
        # ---- Phase 0: alive + disk ----
        r = g.request(bytes([0x60, 0x25, 0x00, 0x00, 0x2A, 0x00]), 2.5)
        if not r or r[0] != 0x60:
            log("PEDAL NOT RESPONDING — is it powered and connected? Aborting.")
            return 1
        log(f"Phase 0: pedal alive. list-start reply: {hexdump(r, 40)}")

        r = g.request(bytes([0x60, 0x29, 0x00, 0x00, 0x00, 0x00, 0x00]), 2.5)
        log(f"Phase 0: disk reply: {hexdump(r, 40)}")

        # ---- Phase 1: FLST_SEQ size-field check (Q3) ----
        log("\nPhase 1: FLST_SEQ.ZT2 size field (u35 vs u32le)")
        ex, su32, su35, _ = status(g, "FLST_SEQ.ZT2")
        if ex is True:
            out = "/tmp/FLST_diag.ZT2"
            n = download(g, "FLST_SEQ.ZT2", out, verbose=False)
            log(f"  reported: u32le={su32}  u35={su35}   actual content={n}")
            if n == su35:
                log("  -> CONFIRMED: size field is u35 (128-based), NOT u32le")
            elif n == su32:
                log("  -> size field is u32le")
            else:
                log("  -> size field matches NEITHER — investigate")
        else:
            log(f"  FLST_SEQ status: exists={ex} (u32le={su32}, u35={su35})")

        # ---- Phase 2: write round-trips (Q1, Q2) ----
        results = {}
        for name, enc in [("WRTST_P7.ZD2", "pack7"), ("WRTST_R8.ZD2", "raw8")]:
            results[enc] = roundtrip(g, name, enc)
            time.sleep(1.0)

        # ---- Phase 3: verdict + cleanup ----
        log("\n=== VERDICT ===")
        for enc, ok in results.items():
            log(f"  {enc:6s}: {'ROUND-TRIP OK' if ok else 'failed'}")
        winner = [e for e, ok in results.items() if ok]
        if winner:
            log(f"  WRITE PATH CONFIRMED with encoding: {', '.join(winner)}")
            if do_delete:
                for name, enc in [("WRTST_P7.ZD2", "pack7"), ("WRTST_R8.ZD2", "raw8")]:
                    if results[enc]:
                        log(f"  cleanup: deleting {name}")
                        delete_file(g, name)
            return 0
        log("  No encoding round-tripped. Full reply log is in "
            f"{LOGPATH} — check which step first returned 60 03.")
        return 1
    finally:
        g.close()
        save_log()

if __name__ == "__main__":
    sys.exit(main())