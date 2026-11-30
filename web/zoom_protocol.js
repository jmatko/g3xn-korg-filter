/*
 * zoom_protocol.js — G3Xn / Zoom Z-series file + patch protocol, pure logic.
 *
 * Shared by the web UI (web/index.html) and the Node test harness (test/).
 * No DOM, no WebMIDI — just byte-level protocol primitives so the tricky
 * parts (7-bit packing, CRC, ZD2/ZT2 parsing) can be unit-tested offline.
 *
 * Protocol references (both MIT):
 *   - cwoodard1121/zoom-g3xn-agent-skill  (G3Xn-verified, fw 2.20)
 *   - mungewell/zoom-zt2                  (G1Four/MS Plus write path)
 *
 * Every SysEx message is framed:  F0 52 00 6E <body...> F7
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ZoomProtocol = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // CRC-32 (IEEE, as used by zlib / binascii.crc32). Table-driven.
  // ---------------------------------------------------------------------------
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(data) {
    // data: Uint8Array | number[]
    let c = 0xFFFFFFFF;
    for (let i = 0; i < data.length; i++) {
      c = CRC_TABLE[(c ^ data[i]) & 0xFF] ^ (c >>> 8);
    }
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  // Zoom's 5-byte checksum: the INVERTED CRC-32 of the RAW 8-bit payload,
  // emitted as five 7-bit bytes, low group first.
  //
  // Convention (verified): the wire carries (crc32(data) ^ 0xFFFFFFFF). The
  // read path proves it — a verified G3Xn download check is
  //   (stored ^ 0xFFFFFFFF) === crc32(raw)
  // i.e. stored == crc32(raw) ^ 0xFFFFFFFF. mungewell's upload path sends the
  // same thing (binascii.crc32 ^ 0xFFFFFFFF). So the checksum we WRITE must be
  // the inverted value, low 7-bit group first.
  function checksum5(data) {
    const crc = (crc32(data) ^ 0xFFFFFFFF) >>> 0; // inverted
    const out = new Uint8Array(5);
    for (let i = 0; i < 5; i++) out[i] = (crc >>> (7 * i)) & 0x7F;
    return out;
  }

  // ---------------------------------------------------------------------------
  // 7-bit packing — the "high-bit-byte" scheme.
  //   For each group of up to 7 bytes: emit ONE header byte (bit j of header =
  //   bit 7 of byte j) followed by the 7 low bytes (b & 0x7F).
  //   7 bytes -> 8 packed bytes. Packed length = ceil(n/7) * 8.
  // ---------------------------------------------------------------------------
  function pack7(data) {
    // High-bit-byte scheme, matching mungewell/zoom-zt2 pack():
    //   each full group of 7 bytes -> 8 bytes (1 high-bit byte + 7 low bytes).
    //   the LAST group is NOT padded to 8 bytes (mungewell omits the trailing pad).
    const n = data.length;
    const out = [];
    for (let i = 0; i < n; i += 7) {
      const end = Math.min(i + 7, n);
      let high = 0;
      for (let j = i; j < end; j++) if (data[j] & 0x80) high |= 0x40 >> (j - i);
      out.push(high);
      for (let j = i; j < end; j++) out.push(data[j] & 0x7F);
    }
    return new Uint8Array(out);
  }

  function unpack7(packed, length) {
    // length = number of original 8-bit bytes (pack7 pads the last group to a
    // full 8-byte frame, so the caller must tell us how many bytes are real).
    const out = [];
    for (let i = 0; i < packed.length; i += 8) {
      const high = packed[i];
      const avail = Math.min(7, packed.length - i - 1); // data bytes in this frame
      for (let j = 0; j < avail; j++) {
        const b = packed[i + 1 + j];
        out.push(b | ((high & (0x40 >> j)) ? 0x80 : 0));
      }
    }
    return new Uint8Array(out.slice(0, length));
  }

  // ---------------------------------------------------------------------------
  // SysEx framing
  // ---------------------------------------------------------------------------
  const SYSEX = { F0: 0xF0, F7: 0xF7, MANUFACTURER: [0x52, 0x00, 0x6E] };

  // Build a full SysEx message: F0 52 00 6E <body> F7
  function buildSysEx(body) {
    // F0 52 00 6E <body> F7  =>  5 framing bytes total
    const out = new Uint8Array(body.length + 5);
    out[0] = 0xF0;
    out[1] = 0x52; out[2] = 0x00; out[3] = 0x6E;
    out.set(body, 4);
    out[out.length - 1] = 0xF7;
    return out;
  }

  // Strip F0 52 00 6E ... F7 -> body bytes. Returns null if not a matching
  // Zoom SysEx (so callers can ignore unrelated traffic).
  function parseSysEx(msg) {
    if (!msg || msg.length < 6) return null;
    if (msg[0] !== 0xF0 || msg[msg.length - 1] !== 0xF7) return null;
    if (msg[1] !== 0x52 || msg[2] !== 0x00 || msg[3] !== 0x6E) return null;
    return msg.slice(4, msg.length - 1);
  }

  // A file-family reply starts with body[0]==0x60. Status byte is body[4]
  // (==0x04 means "entry/data follows").
  function isFileReply(msg) {
    const b = parseSysEx(msg);
    return b ? b[0] === 0x60 : false;
  }

  // ---------------------------------------------------------------------------
  // ZD2 container header parse
  // ---------------------------------------------------------------------------
  // Layout (see notes/05-webmidi-handoff.md section 4):
  //   0x00 magic "ZDLF"
  //   0x04 length   u32le  (NOT the file size; semantics unknown)
  //   0x08 checksum u32le
  //   0x0C target   u32le  (bitfield)
  //   0x10 unknown (73 bytes)
  //   0x59 version (4 ASCII)
  //   0x5D 00 00
  //   0x5F group    u8
  //   0x60 id       u32le  (top byte == group)
  //   0x64 name     (11 bytes)
  //   0x6D groupname(11 bytes)
  function parseZd2Header(data) {
    const d = data;
    const magic = String.fromCharCode(d[0], d[1], d[2], d[3]);
    if (magic !== 'ZDLF') return null;
    const u32 = off => (d[off] | (d[off + 1] << 8) | (d[off + 2] << 16) | (d[off + 3] << 24)) >>> 0;
    const ascii = (off, n) => {
      let s = '';
      for (let i = 0; i < n; i++) { const c = d[off + i]; if (c === 0) break; s += String.fromCharCode(c); }
      return s;
    };
    return {
      magic,
      lengthField: u32(0x04),
      checksum: u32(0x08),
      target: u32(0x0C),
      version: ascii(0x59, 4),
      group: d[0x5F],
      id: u32(0x60),
      name: ascii(0x64, 11),
      groupname: ascii(0x6F, 11),
      size: d.length,
    };
  }

  // ---------------------------------------------------------------------------
  // ZT2 (FLST_SEQ) parse + rebuild + add/remove effect
  // ---------------------------------------------------------------------------
  // Total 8502 bytes, zero-padded.
  //   Header (78 bytes): 0x00 ">>>\0" ... 0x18 filename(12) ... 0x32 "<<\0" ...
  //   Groups: ">>>\0" + group u8 + pad21 (26B)
  //           entries (26B each): filename(12) + 00 + version(4) + 00 + installed(1) + id u32le + 00 00 00
  //           "<<\0" + group u8 + pad21 (26B)
  const ZT2_SIZE = 8502;
  const ZT2_HEADER = 78;
  const ZT2_GROUP_HDR = 26;
  const ZT2_ENTRY = 26;
  // Header field offsets (verified against mungewell EMPTY.ZT2, 8502 bytes):
  //   0x00 '>>>\0'  0x04 pad22  0x1A filename(12, left-padded)  0x26 pad6
  //   0x2C 0x01     0x2D pad7   0x34 '<<<\0'  0x38 pad22  -> 0x4E (78)
  const ZT2_HDR_NAME = 0x1A;
  const ZT2_HDR_FLAG = 0x2C;
  const ZT2_HDR_FOOT = 0x34;

  function zt2ReadName(d, off, n) {
    let s = '';
    for (let i = 0; i < n; i++) { const c = d[off + i]; if (c === 0) break; s += String.fromCharCode(c); }
    return s;
  }

  function parseZt2(data) {
    if (data.length < ZT2_SIZE) throw new Error('ZT2 too small: ' + data.length);
    const d = data;
    const header = {
      magic: zt2ReadName(d, 0, 3),
      filename: zt2ReadName(d, ZT2_HDR_NAME, 12),
    };
    const groups = [];
    let off = ZT2_HEADER;
    while (off + ZT2_GROUP_HDR <= ZT2_SIZE) {
      if (zt2ReadName(d, off, 3) !== '>>>') break;
      const group = d[off + 4];
      off += ZT2_GROUP_HDR;
      const entries = [];
      // Effect entries are 26-byte records with a 12-byte filename. A group with
      // zero effects goes straight from its '>>>' header to the '<<<' footer
      // (the common case: EMPTY.ZT2 is 19 empty groups, one per effect type).
      // Stop as soon as we hit the footer (filename bytes are '<<<') or an empty
      // filename — never treat the footer as an effect.
      while (off + ZT2_ENTRY <= ZT2_SIZE) {
        const fname = zt2ReadName(d, off, 12);
        if (fname === '' || fname.startsWith('<<<') || fname.startsWith('>>>')) break;
        const version = zt2ReadName(d, off + 13, 4);
        const installed = d[off + 18];
        const id = (d[off + 19] | (d[off + 20] << 8) | (d[off + 21] << 16) | (d[off + 22] << 24)) >>> 0;
        entries.push({ filename: fname, version, installed, id });
        off += ZT2_ENTRY;
      }
      // group footer '<<<' + group + pad21 (26 bytes)
      if (off + ZT2_GROUP_HDR <= ZT2_SIZE && zt2ReadName(d, off, 3) === '<<<') off += ZT2_GROUP_HDR;
      groups.push({ group, entries });
    }
    return { header, groups, size: data.length };
  }

  function zt2WriteName(buf, off, str, n) {
    for (let i = 0; i < n; i++) buf[off + i] = i < str.length ? str.charCodeAt(i) & 0xFF : 0;
  }

  function rebuildZt2(z) {
    const buf = new Uint8Array(ZT2_SIZE); // zero-padded
    // header (offsets verified against mungewell EMPTY.ZT2)
    zt2WriteName(buf, 0, '>>>', 3); buf[3] = 0;
    zt2WriteName(buf, ZT2_HDR_NAME, z.header.filename, 12);
    buf[ZT2_HDR_FLAG] = 1;
    zt2WriteName(buf, ZT2_HDR_FOOT, '<<<', 3); buf[ZT2_HDR_FOOT + 3] = 0;
    // groups
    let off = ZT2_HEADER;
    for (const g of z.groups) {
      zt2WriteName(buf, off, '>>>', 3); buf[off + 3] = 0; buf[off + 4] = g.group;
      off += ZT2_GROUP_HDR;
      for (const e of g.entries) {
        zt2WriteName(buf, off, e.filename, 12);
        buf[off + 12] = 0;
        zt2WriteName(buf, off + 13, e.version, 4);
        buf[off + 17] = 0;
        buf[off + 18] = e.installed ? 1 : 0;
        buf[off + 19] = e.id & 0xFF;
        buf[off + 20] = (e.id >> 8) & 0xFF;
        buf[off + 21] = (e.id >> 16) & 0xFF;
        buf[off + 22] = (e.id >> 24) & 0xFF;
        buf[off + 23] = 0; buf[off + 24] = 0; buf[off + 25] = 0;
        off += ZT2_ENTRY;
      }
      zt2WriteName(buf, off, '<<<', 3); buf[off + 3] = 0; buf[off + 4] = g.group;
      off += ZT2_GROUP_HDR;
    }
    return buf;
  }

  // Add an effect entry. Returns a NEW z object (does not mutate input).
  function zt2AddEffect(z, entry) {
    const zc = cloneZt2(z);
    const groupNew = (entry.id >> 24) & 0xFF;
    let g = zc.groups.find(g => g.group === groupNew);
    if (!g) { g = { group: groupNew, entries: [] }; zc.groups.push(g); }
    // remove any existing entry with the same filename
    g.entries = g.entries.filter(e => e.filename !== entry.filename);
    g.entries.push({ filename: entry.filename, version: entry.version, installed: 1, id: entry.id });
    return zc;
  }

  function zt2RemoveEffect(z, filename) {
    const zc = cloneZt2(z);
    for (const g of zc.groups) g.entries = g.entries.filter(e => e.filename !== filename);
    return zc;
  }

  function cloneZt2(z) {
    return {
      header: { ...z.header },
      groups: z.groups.map(g => ({ group: g.group, entries: g.entries.map(e => ({ ...e })) })),
      size: z.size,
    };
  }

  // ---------------------------------------------------------------------------
  // Disk-usage value (for the 60 29 reply).
  // Verified against a real G3Xn reply: bytes 08 00 02 51 24 03  ->  max = 3019571208.
  // That is a 32-bit LITTLE-ENDIAN integer (0x251020008). mungewell's "128-based
  // u35" formula is wrong for the G3Xn, so decode as u32le.
  // ---------------------------------------------------------------------------
  function fromU35(b) {
    // 5 bytes: low 4 bytes are a standard little-endian u32, the 5th byte holds
    // the top bits (here it's a small whole byte, e.g. 0x02). Verified on a real
    // G3Xn reply: 08 00 02 51 24 -> 0x02_25102008 = 3019571208.
    const lo = (b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0;
    return lo + (b[4] * 0x100000000);
  }

  // ---------------------------------------------------------------------------
  // List/check reply filename decode.
  // Reply body (after F0 52 00 6E):  60 04 25 00 00 <6 bytes size/flags> <name cstr>
  //   body[0]=60  body[1]=04 ("entry follows")  body[2]=25 (echo of the request)
  //   name field = body[11..23] (13 bytes).
  // Verified against mungewell file_wild (reads msg.data[14..26]; mido data[0]=0x52,
  // so data[14] == body[11]) and a real G3Xn reply: 60 04 25 00 00 17 00 00 00 00 00 46..
  // (note body[1]==0x04 is the indicator, body[4] is just padding/echo).
  // Returns null if this is not an "entry follows" reply.
  // ---------------------------------------------------------------------------
  function listName(body) {
    if (!body || body[0] !== 0x60 || body[1] !== 0x04) return null;
    // Primary: fixed 13-byte field at body[11].
    let s = '';
    for (let i = 11; i < 24 && i < body.length; i++) {
      const c = body[i];
      if (c === 0) break;
      s += String.fromCharCode(c);
    }
    if (s) return s;
    // Fallback: first printable ASCII run starting at body[11] (in case the field
    // is longer than 13 on some firmware).
    s = '';
    for (let i = 11; i < body.length; i++) {
      const c = body[i];
      if (c === 0) break;
      if (c < 0x20 || c > 0x7e) continue;
      s += String.fromCharCode(c);
    }
    return s || null;
  }

  // ---------------------------------------------------------------------------
  // ZT2: effect toggle + group names (mungewell zoomzt2.py, exact semantics)
  // ---------------------------------------------------------------------------
  const ZT2_GROUP_NAMES = {
    1: 'DYN', 2: 'FILTER', 3: 'DRIVE', 4: 'AMP', 5: 'CAB', 6: 'MOD', 7: 'SFX',
    8: 'DELAY', 9: 'REVERB', 11: 'PEDAL', 20: 'AG_MODEL', 29: 'ACOUSTIC',
    30: 'RHYTHM', 31: 'LOOPER',
  };

  // Flip installed 1<->0 for the entry with this filename (mungewell `-t`).
  // Returns a NEW z object. Throws if the filename is not in the sequence.
  function zt2ToggleEffect(z, filename) {
    const zc = cloneZt2(z);
    let found = false;
    for (const g of zc.groups) {
      for (const e of g.entries) {
        if (e.filename === filename) { e.installed = e.installed ? 0 : 1; found = true; }
      }
    }
    if (!found) throw new Error('zt2ToggleEffect: no such effect: ' + filename);
    return zc;
  }

  // ---------------------------------------------------------------------------
  // ZD2 full-section parse (mungewell decode_effect.py layout, generalized).
  //
  // Header (verified on both our G3Xn and MS Plus Traveler files):
  //   0x00 "ZDLF"  0x04 length u32  0x08 checksum u32 (INVERTED crc32 of
  //   bytes 12..len-16, i.e. everything between the checksum and the 16-byte
  //   trailer)  0x0C targets u32 (BitsSwapped bitfield, informational)  0x10
  //   target u32  0x14 unknown (73 B)  0x59 version (4 ASCII)  0x5D 00 00
  //   0x5F group u8  0x60 id u32le  0x64 name (11 B)  0x6D groupname (11 B)
  //   0x76 unknown4 (3 B)  0x79 00 00 00  -> 0x7C on stock MS-Plus effects.
  //
  // NOTE: G3Xn-format files (to_g3xn_format.py) have FOUR extra zero bytes at
  // the end of the header, so the first section starts at 0x80. We therefore
  // locate the first section by walking to the next known magic instead of
  // assuming a fixed header end.
  // ---------------------------------------------------------------------------
  const ZD2_SECTIONS = ['ICON', 'TXJ1', 'TXE1', 'INFO', 'INF2', 'CCOE', 'DATA', 'PRMJ', 'PRME'];

  function parseZd2(data) {
    const d = data;
    const magic = String.fromCharCode(d[0], d[1], d[2], d[3]);
    if (magic !== 'ZDLF') return null;
    const u32 = off => (d[off] | (d[off + 1] << 8) | (d[off + 2] << 16) | (d[off + 3] << 24)) >>> 0;
    const ascii = (off, n) => {
      let s = '';
      for (let i = 0; i < n; i++) { const c = d[off + i]; if (c === 0) break; s += String.fromCharCode(c); }
      return s;
    };
    const header = {
      magic,
      lengthField: u32(0x04),
      checksum: u32(0x08),
      targets: u32(0x0C),
      target: u32(0x10),
      version: ascii(0x59, 4),
      group: d[0x5F],
      id: u32(0x60),
      name: ascii(0x64, 11),
      groupname: ascii(0x6F, 11),
    };
    // First section: the 0x7C layout (stock MS-Plus) starts right after the
    // header; G3Xn-format files add 4 zero bytes (0x80). Walk forward from
    // 0x7C to the first known section magic.
    let off = 0x7C;
    while (off + 8 <= d.length) {
      const m = String.fromCharCode(d[off], d[off + 1], d[off + 2], d[off + 3]);
      if (ZD2_SECTIONS.indexOf(m) >= 0) break;
      off++;
    }
    const sections = {};
    const order = [];
    while (off + 8 <= d.length) {
      const m = String.fromCharCode(d[off], d[off + 1], d[off + 2], d[off + 3]);
      if (ZD2_SECTIONS.indexOf(m) < 0) break;
      const len = u32(off + 4);
      const start = off + 8;
      if (start + len > d.length) break;
      sections[m] = { offset: off, length: len, data: d.slice(start, start + len) };
      order.push(m);
      off = start + len;
    }
    // INFO carries dspload as the last 4 bytes of its payload (Float32 LE).
    let info = null;
    if (sections.INFO) {
      const iv = sections.INFO.data;
      info = { dspload: new DataView(iv.buffer, iv.byteOffset + iv.length - 4, 4).getFloat32(0, true) };
    }
    return { header, sections, order, info, trailer: d.slice(-16), size: d.length };
  }

  // Verify the stored checksum: inverted CRC-32 of data[12 .. len-16).
  // Verified byte-exact on both our G3Xn and MS Plus Traveler ZD2 files.
  function zd2ChecksumValid(zd2) {
    const d = zd2.data;
    if (!d || d.length < 28) return false;
    return zd2.header.checksum === (crc32(d.slice(12, d.length - 16)) ^ 0xFFFFFFFF) >>> 0;
  }

  // ---------------------------------------------------------------------------
  // ZPTC patch parse (mungewell decode_preset.py, bit-for-bit).
  //
  // Header:
  //   0x00 "PTCF"  0x04 length u32 (= FULL file size)  0x08 version u32
  //   0x0C fx_count u32  0x10 targets u32 (BitsSwapped bitfield)
  //   0x14 target u32  0x18 data (6 B)  0x1E name (10 B, zero padded)
  //   0x28 ids: fx_count u32le
  // Then sections: TXJ1, TXE1, EDTB, PPRM (v1) or PRM2 (v2), NAME (v2 only).
  //
  // EDTB entries: 24 B = unknown(3 B) + 21-byte bitfield stored BYTE-REVERSED.
  // Logical bit order (after reversing the bytes back): unknown(6),
  // param12(12), param11(12), param10(12), param9(12), param8(8), param7(8),
  // param6(8), param5(12), param4(12), param3(12), param2(12), param1(12),
  // id(29), enabled(1).  Parsed with BigInt.
  // ---------------------------------------------------------------------------
  const EDTB_FIELDS = [
    ['unknown', 6], ['param12', 12], ['param11', 12], ['param10', 12], ['param9', 12],
    ['param8', 8], ['param7', 8], ['param6', 8],
    ['param5', 12], ['param4', 12], ['param3', 12], ['param2', 12], ['param1', 12],
    ['id', 29], ['enabled', 1],
  ];
  const PPRM_V1_FIELDS = [
    ['byte11', 8], ['byte10', 8], ['byte09', 7], ['editSlot', 3], ['patchVolume', 7],
    ['byte07', 7], ['byte06', 8], ['byte05', 8], ['byte04', 8], ['byte03', 8],
    ['byte02', 8], ['byte01', 8], ['byte00', 8],
  ];
  const PPRM_V2_FIELDS = [
    ['byte31', 4], ['tempo', 8], ['byte30', 4], ['byte29', 8], ['byte28', 8],
    ['byte27', 8], ['byte26', 8], ['byte25', 8], ['byte24', 6],
    ['lineselSlot', 11], ['bpmSlot', 11], ['preampSlot', 11], ['byte20', 1],
    ['byte19', 8], ['byte18', 8], ['byte17', 8], ['byte16', 8], ['byte15', 8],
    ['byte14', 8], ['byte13', 3], ['rightPosition', 4], ['byte13b', 1],
    ['editSlotBits', 16], ['editSlot', 3], ['byte10', 1], ['patchVolume', 7],
    ['rhythmSlot', 11], ['looperSlot', 11], ['byte06', 7], ['byte05', 4],
    ['expressionSlot', 11], ['invalidFXSlot', 11], ['byte02', 6], ['byte01', 8], ['byte00', 8],
  ];

  function bitFields(bytes, fields) {
    // bytes: the section payload in LOGICAL order (already un-reversed).
    // Fields are packed MSB-first (construct Bitwise): the first field starts
    // at the top of the bit array and each field is read then the cursor
    // moves down.
    let bits = 0n;
    for (let i = 0; i < bytes.length; i++) bits = (bits << 8n) | BigInt(bytes[i]);
    const out = {};
    let shift = BigInt(bytes.length * 8);
    for (const [name, w] of fields) {
      shift -= BigInt(w);
      const mask = (1n << BigInt(w)) - 1n;
      out[name] = Number((bits >> shift) & mask);
    }
    return out;
  }

  function zptcSection(d, off, magic) {
    // Returns {offset, length, data} or null if the magic is not there.
    if (off + 8 > d.length) return null;
    const m = String.fromCharCode(d[off], d[off + 1], d[off + 2], d[off + 3]);
    if (m !== magic) return null;
    const len = (d[off + 4] | (d[off + 5] << 8) | (d[off + 6] << 16) | (d[off + 7] << 24)) >>> 0;
    if (off + 8 + len > d.length) return null;
    return { offset: off, length: len, data: d.slice(off + 8, off + 8 + len) };
  }

  function parseZptc(data) {
    const d = data;
    if (d.length < 0x24 || String.fromCharCode(d[0], d[1], d[2], d[3]) !== 'PTCF') {
      throw new Error('not a ZPTC patch');
    }
    const u32 = off => (d[off] | (d[off + 1] << 8) | (d[off + 2] << 16) | (d[off + 3] << 24)) >>> 0;
    const version = u32(0x08);
    const fxCount = u32(0x0C);
    // NOTE: 'targets' is an informational Peek that reads the SAME 4 bytes as
    // 'target' (mungewell decode_preset.py) — it does not consume its own bytes.
    // Layout: 0x10 target/targets u32, 0x14 data (6 B), 0x1A name (10 B),
    // 0x24 ids (fx_count * 4), then sections.
    const name = zt2ReadName(d, 0x1A, 10);
    const ids = [];
    for (let i = 0; i < fxCount; i++) ids.push(u32(0x24 + i * 4));
    let off = 0x24 + fxCount * 4;
    const txj1 = zptcSection(d, off, 'TXJ1'); if (txj1) off = txj1.offset + 8 + txj1.length;
    const txe1 = zptcSection(d, off, 'TXE1'); if (txe1) off = txe1.offset + 8 + txe1.length;
    const edt = zptcSection(d, off, 'EDTB'); if (edt) off = edt.offset + 8 + edt.length;
    if (!edt) throw new Error('ZPTC missing EDTB');
    const effects = [];
    for (let i = 0; i < edt.length; i += 24) {
      // mungewell: ByteSwapped(Bytes(24)) reverses the WHOLE 24-byte record
      // (unknown 3 B + 21 B bitfield), then Bitwise parses it MSB-first.
      const rec = edt.data.slice(i, i + 24);
      const rev = Array.from(rec).reverse(); // logical order (mungewell ByteSwapped(Bytes(24)))
      // 3 unknown bytes, then the 21-byte bitfield parsed MSB-first.
      const f = bitFields(rev.slice(3), EDTB_FIELDS);
      effects.push(Object.assign({ unknownBytes: Array.from(rev.slice(0, 3)) }, f));
    }
    const isV2 = version > 1;
    const prrmMagic = isV2 ? 'PRM2' : 'PPRM';
    const prrm = zptcSection(d, off, prrmMagic); if (prrm) off = prrm.offset + 8 + prrm.length;
    if (!prrm) throw new Error('ZPTC missing ' + prrmMagic);
    const prrmFields = bitFields(Array.from(prrm.data).reverse(), isV2 ? PPRM_V2_FIELDS : PPRM_V1_FIELDS);
    let name2 = null;
    if (isV2) {
      const nm = zptcSection(d, off, 'NAME'); if (nm) off = nm.offset + 8 + nm.length;
      if (nm) name2 = zt2ReadName(nm.data, 0, nm.length);
    }
    return {
      magic: 'PTCF',
      lengthField: u32(0x04),
      version,
      fxCount,
      targets: u32(0x10), // informational bitfield (Peek in mungewell)
      target: u32(0x10),  // same 4 bytes, as a u32 (the pedal id)
      name,
      ids,
      txj1: txj1 ? txj1.data : null,
      txe1: txe1 ? zt2ReadName(txe1.data, 0, txe1.length) : null,
      effects,
      prrm: prrmFields,
      prrmMagic,
      name2,
      size: d.length,
    };
  }

  // ---------------------------------------------------------------------------
  // Midi2u — 16-bit value carried as two 7-bit MIDI bytes (mungewell decode_preset).
  //   encode: (v & 0x7f) + ((v & 0x3f80) << 1)
  //   decode: (v & 0x7f) + ((v & 0x7f00) >> 1)
  // Round-trips 0..0x3FFF.
  // ---------------------------------------------------------------------------
  function midi2uEncode(v) { return ((v & 0x7F) + ((v & 0x3F80) << 1)) >>> 0; }
  function midi2uDecode(v) { return ((v & 0x7F) + ((v & 0x7F00) >> 1)) >>> 0; }

  // ---------------------------------------------------------------------------
  // Patch SysEx (mungewell zoomzt2.py, exact). All bodies are the bytes AFTER
  // F0 52 00 6E; pass them through buildSysEx() to frame them.
  // ---------------------------------------------------------------------------
  // Request: body = 44.  Reply: 44 ... count(14b) psize(14b) ... bsize(14b).
  //   count = body[5]*128 + body[4]  (number of patches)
  //   psize = body[7]*128 + body[6]  (patch size in bytes)
  //   bsize = body[11]*128 + body[10] (patches per bank)
  function patchCheckBody() { return new Uint8Array([0x44]); }
  function patchCheckReply(body) {
    if (!body || body[0] !== 0x44) return null;
    return {
      count: body[5] * 128 + body[4],
      psize: body[7] * 128 + body[6],
      bsize: body[11] * 128 + body[10],
    };
  }

  // 1-based location -> (bank, loc) using the bsize from patch_check.
  function patchBankLoc(location, bsize) {
    if (location < 1) throw new Error('location is 1-based');
    const bank = Math.floor((location - 1) / bsize);
    return { bank, loc: location - bank * bsize - 1 };
  }

  // Request: body = 46 00 00 <bank 14b> <loc 14b>.
  function patchDownloadBody(location, bsize) {
    const { bank, loc } = patchBankLoc(location, bsize);
    return new Uint8Array([0x46, 0x00, 0x00, bank & 0x7F, bank >> 7, loc & 0x7F, loc >> 7]);
  }

  // Reply: 47 00 00 <bank> <loc> <len 14b @ body[10..11]> <pack7 data> <crc5>.
  // The last 5 bytes are the INVERTED crc32(raw) as 7-bit groups, low first.
  function parsePatchReply(body) {
    if (!body || body[0] !== 0x47) return null;
    const len = body[11] * 128 + body[10];
    if (len === 0) return { raw: new Uint8Array(0), crcOk: false, bank: 0, loc: 0 };
    const packedLen = len + Math.floor(len / 7) + 1;
    const packed = body.slice(12, 12 + packedLen);
    const crc5 = body.slice(body.length - 5);
    const raw = unpack7(packed, len);
    let crcOk = false;
    if (raw.length === len && crc5.length === 5) {
      let stored = 0;
      for (let i = 0; i < 5; i++) stored += crc5[i] << (7 * i);
      crcOk = ((stored ^ 0xFFFFFFFF) >>> 0) === crc32(raw);
    }
    return { raw, crcOk, bank: body[4], loc: body[6] };
  }

  // Build a patch_download REPLY (for tests / mocks): 47 00 00 <bank> <loc>
  // <len 14b> <pack7> <crc5 inverted>.
  function patchDownloadReply(bank, loc, raw) {
    const len = raw.length;
    const packed = pack7(raw);
    const crc = (crc32(raw) ^ 0xFFFFFFFF) >>> 0;
    const body = new Uint8Array(12 + packed.length + 5);
    body[0] = 0x47; body[1] = 0; body[2] = 0;
    body[4] = bank & 0x7F; body[5] = bank >> 7;
    body[6] = loc & 0x7F; body[7] = loc >> 7;
    body[10] = len & 0x7F; body[11] = (len >> 7) & 0x7F;
    body.set(packed, 12);
    for (let i = 0; i < 5; i++) body[12 + packed.length + i] = (crc >>> (7 * i)) & 0x7F;
    return body;
  }

  // Request: body = 45 00 00 <bank 14b> <loc 14b> <len 14b> <pack7> <crc5 inverted>.
  function patchUploadBody(location, bsize, data) {
    const { bank, loc } = patchBankLoc(location, bsize);
    const len = data.length;
    const packed = pack7(data);
    const crc = (crc32(data) ^ 0xFFFFFFFF) >>> 0;
    const body = new Uint8Array(12 + packed.length + 5);
    body[0] = 0x45; body[1] = 0; body[2] = 0;
    body[4] = bank & 0x7F; body[5] = bank >> 7;
    body[6] = loc & 0x7F; body[7] = loc >> 7;
    body[8] = len & 0x7F; body[9] = (len >> 7) & 0x7F;
    body.set(packed, 12);
    for (let i = 0; i < 5; i++) body[12 + packed.length + i] = (crc >>> (7 * i)) & 0x7F;
    return body;
  }

  // Request: body = 64 13.  Reply: 64 12 01 <len 14b @ body[6..7]> <pack7> <crc5>.
  function patchCurrentRequest() { return new Uint8Array([0x64, 0x13]); }
  function parseCurrentPatch(body) {
    if (!body || body[0] !== 0x64 || body[1] !== 0x12) return null;
    const len = body[7] * 128 + body[6];
    if (len === 0) return { raw: new Uint8Array(0), crcOk: false };
    const packedLen = len + Math.floor(len / 7) + 1;
    const raw = unpack7(body.slice(8, 8 + packedLen), len);
    let crcOk = false;
    const crc5 = body.slice(body.length - 5);
    if (raw.length === len && crc5.length === 5) {
      let stored = 0;
      for (let i = 0; i < 5; i++) stored += crc5[i] << (7 * i);
      crcOk = ((stored ^ 0xFFFFFFFF) >>> 0) === crc32(raw);
    }
    return { raw, crcOk };
  }

  // ---------------------------------------------------------------------------
  // File upload sequence (mungewell file_upload + file_close, exact bytes).
  // Returns an array of SysEx BODIES (frame each with buildSysEx()).
  // NOTE: unverified on G3Xn (pedal disconnected); see notes/14.
  // ---------------------------------------------------------------------------
  function fileUploadSequence(name, data) {
    const nameBytes = [];
    for (let i = 0; i < name.length; i++) nameBytes.push(name.charCodeAt(i) & 0xFF);
    nameBytes.push(0);
    const bodies = [];
    bodies.push(new Uint8Array([0x60, 0x24].concat(nameBytes)));            // create
    bodies.push(new Uint8Array([0x60, 0x20, 0x01, 0, 0, 0, 0, 0, 0, 0, 0].concat(nameBytes))); // open write
    let rest = new Uint8Array(data);
    while (rest.length > 0) {
      const chunk = rest.slice(0, 512);
      rest = rest.slice(512);
      const packed = pack7(chunk);
      const crc = (crc32(chunk) ^ 0xFFFFFFFF) >>> 0;
      const body = new Uint8Array([0x60, 0x23, 0x40, 0, 0, 0, 0,
        chunk.length & 0x7F, (chunk.length >> 7) & 0x7F, 0, 0, 0].concat(Array.from(packed), [0, 0, 0, 0, 0]));
      for (let i = 0; i < 5; i++) body[body.length - 5 + i] = (crc >>> (7 * i)) & 0x7F;
      bodies.push(body);
    }
    bodies.push(new Uint8Array([0x60, 0x21, 0x40, 0, 0, 0, 0]));            // close
    bodies.push(new Uint8Array([0x60, 0x09]));                              // term
    return bodies;
  }

  return {
    crc32, checksum5,
    pack7, unpack7,
    SYSEX, buildSysEx, parseSysEx, isFileReply,
    parseZd2Header, parseZd2, zd2ChecksumValid, ZD2_SECTIONS,
    ZT2_SIZE, ZT2_GROUP_NAMES,
    parseZt2, rebuildZt2, zt2AddEffect, zt2RemoveEffect, zt2ToggleEffect,
    fromU35, listName,
    parseZptc, EDTB_FIELDS, PPRM_V1_FIELDS, PPRM_V2_FIELDS,
    midi2uEncode, midi2uDecode,
    patchCheckBody, patchCheckReply, patchBankLoc, patchDownloadBody,
    parsePatchReply, patchDownloadReply, patchUploadBody,
    patchCurrentRequest, parseCurrentPatch,
    fileUploadSequence,
  };
});