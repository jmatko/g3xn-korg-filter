#!/usr/bin/env node
/*
 * test/protocol_test.js — offline unit tests for web/zoom_protocol.js
 * Run: node test/protocol_test.js
 */
const P = require('../web/zoom_protocol.js');
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function t(name, ok) {
  if (ok) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name); }
}

// 1. pack7/unpack7 round-trip on many sizes
let allOk = true;
for (const n of [1, 2, 3, 5, 6, 7, 8, 512, 8017, 12345]) {
  const data = new Uint8Array(n);
  for (let i = 0; i < n; i++) data[i] = (i * 31 + 7) & 0xFF;
  const up = P.unpack7(P.pack7(data), n);
  let ok = up.length === n;
  for (let i = 0; i < n && ok; i++) if (up[i] !== data[i]) ok = false;
  if (!ok) allOk = false;
}
t('pack7/unpack7 round-trip (1..12345)', allOk);

// 2. crc32 known vector (CRC32 of "123456789" = 0xCBF43926)
t('crc32("123456789")=0xcbf43926', P.crc32(new TextEncoder().encode('123456789')) === 0xCBF43926);

// 3. ZD2 header parse on a synthetic G3Xn-layout header
//    (the real built .ZD2 files now live in the traveler-zd2 repo; this
//     exercises the header parser without needing a built effect)
{
  // Offsets per parseZd2Header: magic@0, lengthField u32@4, checksum u32@8,
  // target u32@0x0C, version@0x59, group@0x5F, id u32@0x60, name@0x64
  const hdr = Buffer.alloc(0x80);
  hdr.write('ZDLF', 0, 'ascii');
  hdr.writeUInt32LE(0x78, 0x04);         // length field (NOT file size)
  hdr.writeUInt32LE(0xDEADBEEF, 0x08);   // checksum (not validated by header parse)
  hdr.writeUInt32LE(0x00000091, 0x0C);   // target: G3Xn bits
  hdr.write('1.40', 0x59, 'ascii');      // version
  hdr[0x5F] = 0x0b;                      // group: PEDAL
  hdr.writeUInt32LE(0x0b001010, 0x60);   // id
  hdr.write('Traveler', 0x64, 'ascii');  // name (11 bytes, zero-padded)
  const h = P.parseZd2Header(new Uint8Array(hdr));
  t('ZD2 header parse (synthetic G3Xn layout)',
    h.name === 'Traveler' && h.group === 0x0b && h.id === 0x0b001010);
}

// 4. fromU35 (disk-usage value, verified on real G3Xn reply)
//    max bytes 08 00 02 51 24  ->  0x2451020008 = 155977908232
t('fromU35 disk-max = 155977908232', P.fromU35(new Uint8Array([0x08, 0x00, 0x02, 0x51, 0x24])) === 155977908232);
t('fromU35 avail = 3', P.fromU35(new Uint8Array([0x03, 0x00, 0x00, 0x00, 0x00])) === 3);
t('fromU35([5,2,0,0,0])=517', P.fromU35(new Uint8Array([5, 2, 0, 0, 0])) === (5 | (2 << 8)));

// 5. SysEx frame round-trip
const body = new Uint8Array([0x60, 0x05, 0x00]);
const msg = P.buildSysEx(body);
const back = P.parseSysEx(msg);
t('buildSysEx/parseSysEx round-trip',
  msg[0] === 0xF0 && msg[msg.length - 1] === 0xF7 && back.length === 3 && back[0] === 0x60);

// 6. checksum5 is 5 bytes
t('checksum5 length 5', P.checksum5(new Uint8Array([1, 2, 3, 4, 5])).length === 5);

// 6b. listName — decode a real G3Xn list reply (from the captured log):
//     < f0 52 00 6e 60 04 25 00 00 17 00 00 00 00 00 46 ...
//     body = 60 04 25 00 00 17 00 00 00 00 00 46 ...  -> name starts at body[11] = 'F'
{
  const body = new Uint8Array([0x60,0x04,0x25,0x00,0x00,0x17,0x00,0x00,0x00,0x00,0x00,
    0x46,0x4c,0x53,0x54,0x5f,0x53,0x45,0x51,0x00,0x00,0x00]); // 'FLST_SEQ\0'
  const n = P.listName(body);
  t('listName real reply -> FLST_SEQ', n === 'FLST_SEQ');
  // a non-entry reply (status 03) must return null
  const noentry = new Uint8Array([0x60,0x03,0x00,0x00,0x00,0x00,0x00]);
  t('listName non-entry -> null', P.listName(noentry) === null);
}

// 6c. ZT2 (FLST_SEQ) round-trip against the real mungewell EMPTY.ZT2 sample.
//     This is the safety check for the uninstall flow: if parse->rebuild is not
//     byte-for-byte identical, we would corrupt the pedal's effect sequence.
{
  const fs = require('fs');
  const path = require('path');
  const raw = new Uint8Array(fs.readFileSync(path.join(__dirname, 'fixtures', 'EMPTY.ZT2')));
  const z = P.parseZt2(raw);
  t('ZT2 header filename = BYPASS.ZD2', z.header.filename === 'BYPASS.ZD2');
  t('ZT2 has >0 groups', z.groups.length >= 10);
  t('ZT2 EMPTY sample has 0 effects', z.groups.reduce((a, g) => a + g.entries.length, 0) === 0);
  const rebuilt = P.rebuildZt2(z);
  let diff = 0;
  for (let i = 0; i < raw.length; i++) if (raw[i] !== rebuilt[i]) diff++;
  t('ZT2 parse->rebuild is byte-for-byte identical', diff === 0);
  // add an effect, rebuild, confirm it appears and size stays 8502
  const z2 = P.zt2AddEffect(z, { filename: 'XXTRVL.ZD2', version: '1.00', id: 0x02001010 });
  const r2 = P.rebuildZt2(z2);
  t('ZT2 add-effect keeps size 8502', r2.length === 8502);
  t('ZT2 added effect present', z2.groups.some(g => g.entries.some(e => e.filename === 'XXTRVL.ZD2')));
  // remove it again -> back to original
  const z3 = P.zt2RemoveEffect(z2, 'XXTRVL.ZD2');
  const r3 = P.rebuildZt2(z3);
  let diff3 = 0;
  for (let i = 0; i < raw.length; i++) if (raw[i] !== r3[i]) diff3++;
  t('ZT2 add->remove restores original bytes', diff3 === 0);
}

// 7. pack7 matches mungewell reference on random data (inline reference)
function mwPack(data) {
  // Faithful port of mungewell/zoom-zt2 pack(): encode is a 1-indexed buffer,
  // so the high-bit shift is >> len(encode) (2 for the 1st byte, 3 for the 2nd, ...).
  const packet = [];
  let encode = [0];
  for (const byte of data) {
    encode[0] = encode[0] + ((byte & 0x80) >> encode.length);
    encode.push(byte & 0x7f);
    if (encode.length > 7) { packet.push(...encode); encode = [0]; }
  }
  if (encode.length > 1) packet.push(...encode);
  return packet;
}
let packOk = true;
for (let trial = 0; trial < 100; trial++) {
  const n = 1 + Math.floor(Math.random() * 512);
  const data = new Uint8Array(n);
  for (let i = 0; i < n; i++) data[i] = Math.floor(Math.random() * 256);
  const mine = Array.from(P.pack7(data));
  const ref = mwPack(Array.from(data));
  if (mine.length !== ref.length || mine.some((b, i) => b !== ref[i])) packOk = false;
}
t('pack7 matches mungewell reference (100 random)', packOk);

// 8. ZT2 toggle (mungewell `-t` semantics): flip installed, restore on second
//    toggle, and the ONLY byte that changes is the installed byte.
{
  const raw = new Uint8Array(fs.readFileSync(path.join(__dirname, 'fixtures', 'G3_G5_everything.zt2')));
  const z = P.parseZt2(raw);
  // find an installed effect
  let victim = null;
  for (const g of z.groups) for (const e of g.entries) if (e.installed === 1) victim = e;
  if (victim) {
    const zt = P.zt2ToggleEffect(z, victim.filename);
    const rt = P.rebuildZt2(zt);
    let diffs = [];
    for (let i = 0; i < raw.length; i++) if (raw[i] !== rt[i]) diffs.push(i);
    // exactly one byte changed: the installed flag, now 0
    const e2 = zt.groups.flatMap(g => g.entries).find(e => e.filename === victim.filename);
    t('ZT2 toggle flips installed to 0', e2.installed === 0 && victim.installed === 1);
    t('ZT2 toggle changes exactly one byte', diffs.length === 1 && rt[diffs[0]] === 0 && raw[diffs[0]] === 1);
    // toggle back -> byte-identical
    const zt2 = P.zt2ToggleEffect(zt, victim.filename);
    const rt2 = P.rebuildZt2(zt2);
    let same = rt2.length === raw.length;
    for (let i = 0; i < raw.length && same; i++) if (raw[i] !== rt2[i]) same = false;
    t('ZT2 toggle twice restores original bytes', same);
    // unknown filename throws
    let threw = false;
    try { P.zt2ToggleEffect(z, 'NOPE.ZD2'); } catch (e) { threw = true; }
    t('ZT2 toggle unknown filename throws', threw);
  } else {
    console.log('  SKIP ZT2 toggle (no installed effects in fixture)');
  }
}

// 9. ZD2 full-section parse. The built effect files now live in the
//    traveler-zd2 repo (jmatko/traveler-zd2); if a .ZD2 is present under
//    files/ (e.g. copied over for a round-trip test), validate it fully.
{
  const cases = [
    ['files/g3xn/XXTRVL.ZD2', { group: 0x0b, name: 'Traveler', version: '1.40', icon: 182 }],
    ['files/msplus/XXTRVL.ZD2', { group: 0x07, name: 'Traveler', version: '1.00', icon: 936 }],
  ];
  let any = false;
  for (const [rel, exp] of cases) {
    const p = path.join(__dirname, '..', rel);
    if (!fs.existsSync(p)) continue;
    any = true;
    const d = new Uint8Array(fs.readFileSync(p));
    const zd = P.parseZd2(d);
    t(`ZD2 parse ${rel}: header`, zd.header.name === exp.name && zd.header.group === exp.group && zd.header.version === exp.version);
    t(`ZD2 parse ${rel}: section order`, JSON.stringify(zd.order) === JSON.stringify(['ICON', 'TXJ1', 'TXE1', 'INFO', 'DATA', 'PRMJ', 'PRME']));
    t(`ZD2 parse ${rel}: checksum valid (inverted crc32 of [12, len-16))`, P.zd2ChecksumValid({ data: d, header: zd.header }));
    t(`ZD2 parse ${rel}: ICON ${exp.icon} B`, zd.sections.ICON.length === exp.icon);
    t(`ZD2 parse ${rel}: INFO dspload is a float`, Number.isFinite(zd.info.dspload) && zd.info.dspload > 0);
    t(`ZD2 parse ${rel}: DATA present`, zd.sections.DATA.length > 1000);
  }
  if (!any) console.log('  SKIP ZD2 full parse (no built .ZD2 under files/ — see traveler-zd2 repo)');
}

// 10. ZPTC parse against the golden fixtures (validated through mungewell's own
//     parser when the fixtures were generated; see notes/14)
{
  const expected = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'SYNTH_expected.json'), 'utf8'));
  for (const [tag, file] of [['v1', 'SYNTH_v1.ZPTC'], ['v2', 'SYNTH_v2.ZPTC']]) {
    const exp = expected[tag];
    const d = new Uint8Array(fs.readFileSync(path.join(__dirname, 'fixtures', file)));
    const z = P.parseZptc(d);
    t(`ZPTC ${tag}: header`, z.version === exp.version && z.fxCount === exp.fx_count && z.name === exp.name && z.target === exp.target && z.lengthField === exp.length && z.size === exp.length);
    const idsOk = exp.ids.every((h, i) => z.ids[i] === parseInt(h, 16));
    t(`ZPTC ${tag}: ids`, idsOk);
    // NOTE: the parser returns `enabled` as 0/1; the golden JSON stores
    // booleans, so compare via Boolean() (1 === true is false).
    const fxOk = z.effects.every((e, i) => {
      const ef = exp.effects[i];
      return Boolean(e.enabled) === Boolean(ef.enabled) && e.id === ef.id &&
        [1,2,3,4,5,6,7,8,9,10,11,12].every(n => e['param' + n] === ef['param' + n]);
    });
    t(`ZPTC ${tag}: all effect bitfields`, fxOk);
    const pf = exp.prrm;
    const prrmOk = Object.entries(pf).every(([k, v]) => z.prrm[k] === v);
    t(`ZPTC ${tag}: PPRM${z.prrmMagic === 'PRM2' ? '2' : ''} fields`, prrmOk);
    if (tag === 'v2') t('ZPTC v2: NAME section', z.name2 === exp.name2);
    if (tag === 'v1') t('ZPTC v1: no NAME section', z.name2 === null);
  }
}

// 11. Midi2u codec: round-trips 0..0x3FFF and the known vector enc(169)=0x129
let m2uOk = true;
for (let v = 0; v < 0x4000; v++) if (P.midi2uDecode(P.midi2uEncode(v)) !== v) m2uOk = false;
t('midi2u round-trip 0..0x3FFF', m2uOk);
t('midi2uEncode(169) = 0x129', P.midi2uEncode(169) === 0x129);

// 12. Patch SysEx builders/parsers
{
  // patch_check reply decode (mungewell offsets: field = pkt[hi]*128 + pkt[lo])
  // count=0x134 -> lo 0x34 hi 0x02; psize=0x560 -> lo 0x60 hi 0x0A; bsize=0x410 -> lo 0x10 hi 0x08
  const chk = new Uint8Array([0x44, 0, 0, 0, 0x34, 0x02, 0x60, 0x0A, 0, 0, 0x10, 0x08]);
  const pc = P.patchCheckReply(chk);
  t('patchCheckReply: count/psize/bsize', pc.count === 0x134 && pc.psize === 0x560 && pc.bsize === 0x410);
  // bank/loc mapping
  t('patchBankLoc 1-based', JSON.stringify(P.patchBankLoc(1, 1024)) === JSON.stringify({ bank: 0, loc: 0 }));
  t('patchBankLoc across bank', JSON.stringify(P.patchBankLoc(1025, 1024)) === JSON.stringify({ bank: 1, loc: 0 }));
  // download request bytes
  const dl = P.patchDownloadBody(1025, 1024);
  t('patchDownloadBody = 46 00 00 01 00 00 00', Array.from(dl).join(' ') === '70 0 0 1 0 0 0');
  // download reply round-trip (build -> parse), incl. CRC check
  const raw = new Uint8Array(1234);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 131 + 17) & 0xFF;
  const reply = P.patchDownloadReply(1, 4, raw);
  const pr = P.parsePatchReply(reply);
  t('patch reply round-trip: raw identical', pr.raw.length === raw.length && Array.from(pr.raw).every((b, i) => b === raw[i]));
  t('patch reply round-trip: crc ok', pr.crcOk === true);
  // corrupt a data byte -> crc must fail
  reply[12] ^= 0x40;
  t('patch reply corrupt data: crc fails', P.parsePatchReply(reply).crcOk === false);
  // upload body golden layout: 45 00 00 <bank> <loc> <len lo hi> <pack7> <crc5>
  // location=3, bsize=2 -> bank=(3-1)/2=1, loc=3-1*2-1=0
  const up = P.patchUploadBody(3, 2, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
  t('patchUploadBody header', up[0] === 0x45 && up[1] === 0 && up[2] === 0 && up[4] === 1 && up[5] === 0 && up[6] === 0 && up[7] === 0);
  t('patchUploadBody length 14b', up[8] === 8 && up[9] === 0);
  const upPacked = P.pack7(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
  const upCrc = (P.crc32(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])) ^ 0xFFFFFFFF) >>> 0;
  let upOk = up.length === 12 + upPacked.length + 5;
  for (let i = 0; upOk && i < upPacked.length; i++) if (up[12 + i] !== upPacked[i]) upOk = false;
  for (let i = 0; upOk && i < 5; i++) if (up[12 + upPacked.length + i] !== ((upCrc >>> (7 * i)) & 0x7F)) upOk = false;
  t('patchUploadBody pack7 + inverted crc5 layout', upOk);
  // current-patch request + reply round-trip
  t('patchCurrentRequest = 64 13', Array.from(P.patchCurrentRequest()).join(' ') === '100 19');
}

// 13. fileUploadSequence (mungewell file_upload + file_close, exact bytes)
{
  const data = new Uint8Array(1200); // 512 + 512 + 176 -> 3 blocks
  for (let i = 0; i < data.length; i++) data[i] = i & 0xFF;
  const seq = P.fileUploadSequence('XXTRVL.ZD2', data);
  // 1 create + 1 open + 3 blocks + 1 close + 1 term
  t('upload seq message count', seq.length === 7);
  t('upload seq: create = 60 24 <name\0>', seq[0][0] === 0x60 && seq[0][1] === 0x24 &&
    Array.from(seq[0].slice(2)).map(b => String.fromCharCode(b)).join('') === 'XXTRVL.ZD2\u0000');
  t('upload seq: open = 60 20 01 + name', seq[1][0] === 0x60 && seq[1][1] === 0x20 && seq[1][2] === 0x01 &&
    Array.from(seq[1].slice(11)).map(b => String.fromCharCode(b)).join('') === 'XXTRVL.ZD2\u0000');
  t('upload seq: blocks are 60 23 40', seq[2][0] === 0x60 && seq[2][1] === 0x23 && seq[2][2] === 0x40 &&
    seq[3][1] === 0x23 && seq[4][1] === 0x23);
  // mungewell 14-bit length: lo = len & 0x7f, hi = (len >> 7) & 0x7f
  // 512 -> 0x00 0x04 ; 176 -> 0x30 0x01
  t('upload seq: block lengths 512/512/176 (14b)',
    seq[2][7] === 0x00 && seq[2][8] === 0x04 && seq[3][7] === 0x00 && seq[3][8] === 0x04 && seq[4][7] === 0x30 && seq[4][8] === 0x01);
  // verify block 1 payload: pack7 of first 512 bytes + inverted crc5
  const b1 = seq[2];
  const packed = P.pack7(data.slice(0, 512));
  const crc = (P.crc32(data.slice(0, 512)) ^ 0xFFFFFFFF) >>> 0;
  let ok = b1.length === 12 + packed.length + 5;
  for (let i = 0; ok && i < packed.length; i++) if (b1[12 + i] !== packed[i]) ok = false;
  for (let i = 0; ok && i < 5; i++) if (b1[b1.length - 5 + i] !== ((crc >>> (7 * i)) & 0x7F)) ok = false;
  t('upload seq: block1 pack7 + inverted crc5', ok);
  t('upload seq: close = 60 21 40', seq[5][0] === 0x60 && seq[5][1] === 0x21 && seq[5][2] === 0x40);
  t('upload seq: term = 60 09', seq[6][0] === 0x60 && seq[6][1] === 0x09 && seq[6].length === 2);
}

console.log('');
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);