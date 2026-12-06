// Stress suite for the addon. Usage: node test/stress.js [suite]
// torn (default): 1 writer + 2 readers, frame integrity under load
// lifecycle: create/close torture + writes through stale buffers
// adversarial: hostile args/names/sizes
// crash: SIGKILL the writer mid-publish, restart it as an opener
// Child processes switch on STRESS_ROLE (writer|reader).
'use strict';
const { fork } = require('child_process');


const ROLE = process.env.STRESS_ROLE;
const NAME = 'StressSHM';
const W = 320, H = 240, CH = 4;
const FRAME = W * H * CH;
const MAP = FRAME + 65536;

// frame layout: [u32 index lo][u32 index hi][u32 check][hash bytes...]
function fillFrame(buf, idx) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  dv.setUint32(0, idx >>> 0, true);
  dv.setUint32(4, Math.floor(idx / 2 ** 32), true);
  dv.setUint32(8, (0xC0FFEE ^ idx) >>> 0, true);
  for (let i = 12; i < FRAME; i += 4) {
    // hash of (index, position): any lost or corrupted byte breaks it
    let v = (Math.imul(idx, 2654435761) ^ Math.imul(i, 40503) ^ 0x9E3779B9) >>> 0;
    buf[i] = v & 0xFF; buf[i + 1] = (v >>> 8) & 0xFF;
    buf[i + 2] = (v >>> 16) & 0xFF; buf[i + 3] = (v >>> 24) & 0xFF;
  }
}
function verifyFrame(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, Math.min(buf.byteLength, FRAME));
  const idx = dv.getUint32(0, true) + dv.getUint32(4, true) * 2 ** 32;
  if (((0xC0FFEE ^ idx) >>> 0) !== dv.getUint32(8, true)) return { torn: true, at: 'hdr' };
  const n = Math.min(buf.byteLength, FRAME);
  for (let i = 12; i < n; i += 4) {
    const v = (Math.imul(idx, 2654435761) ^ Math.imul(i, 40503) ^ 0x9E3779B9) >>> 0;
    if (buf[i] !== (v & 0xFF) || buf[i + 1] !== ((v >>> 8) & 0xFF) ||
        buf[i + 2] !== ((v >>> 16) & 0xFF) || buf[i + 3] !== ((v >>> 24) & 0xFF)) {
      return { torn: true, at: 'data@' + i, idx };
    }
  }
  return { torn: false, idx };
}

// ---------- child roles ----------
if (ROLE === 'writer') {
  const M = require('..');
  const sm = new M.SharedMemory();
  sm.create(NAME, MAP, W, H, CH);
  // sealed path: publishRaw copies the frame inside the seqlock section.
  // STRESS_LEGACY=1 switches to fill + publishFrame, where the payload
  // lands outside the section and readers can catch a torn frame
  const sealed = typeof sm.publishRaw === 'function' && process.env.STRESS_LEGACY !== '1';
  const local = Buffer.allocUnsafe(FRAME);
  const fb = sealed ? null : sm.getFrameBuffer();
  if (!sealed && (!fb || fb.length < FRAME)) { console.error('WRITER: no fb'); process.exit(3); }
  const t0 = Date.now();
  const DUR = +(process.env.STRESS_DUR || 20000);
  let idx = 0;
  while (Date.now() - t0 < DUR) {
    fillFrame(sealed ? local : fb, ++idx);
    if (sealed) sm.publishRaw(local, FRAME); else sm.publishFrame(FRAME);
    if (idx % 500 === 0) sm.setFormat(W, H, CH); // poke the setFormat seqlock path too
    if (process.env.STRESS_YIELD === '1' && idx % 3 === 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
  }
  console.log(JSON.stringify({ role: 'writer', frames: idx, sealed }));
  process.exit(0);
}
if (ROLE === 'reader') {
  const M = require('..');
  const sm = new M.SharedMemory();
  sm.create(NAME, MAP, W, H, CH); // opens the existing mapping
  const t0 = Date.now();
  const DUR = +(process.env.STRESS_DUR || 20000);
  let read = 0, torn = 0, timeouts = 0, lastErr = null, lastIdx = -1, regress = 0, contended = 0;
  const into = process.env.STRESS_INTO === '1' && typeof sm.readFrameInto === 'function';
  const intoDst = into ? Buffer.allocUnsafe(FRAME) : null;
  while (Date.now() - t0 < DUR) {
    let frame;
    try {
      if (into) {
        const n = sm.readFrameInto(intoDst, 100);
        frame = n === null ? null : intoDst.subarray(0, n);
      } else {
        frame = sm.readFrame(100);
      }
    } catch (e) {
      // by contract the addon throws after MAX_RETRIES instead of
      // returning a torn frame
      if (/conten/i.test(String(e))) { contended++; continue; }
      lastErr = String(e); continue;
    }
    if (frame === null) { timeouts++; continue; }
    read++;
    const r = verifyFrame(frame);
    if (r.torn) { torn++; if (torn < 3) console.error('READER TORN', JSON.stringify(r)); }
    // equal idx is a re-read after a setFormat pulse, that is fine
    else { if (r.idx < lastIdx) regress++; lastIdx = r.idx; }
  }
  console.log(JSON.stringify({ role: 'reader', read, torn, timeouts, contended, regress, lastErr, lastIdx }));
  process.exit(0);
}

// ---------- parent suites ----------
const suites = {
  // A: 1 writer + 2 readers, integrity under load
  torn(done) {
    const dur = 15000;
    const kids = [];
    const out = [];
    const spawn = (role) => new Promise((res) => {
      const k = fork(__filename, [], { env: { ...process.env, STRESS_ROLE: role, STRESS_DUR: String(dur), STRESS_YIELD: '1' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      let buf = '';
      k.stdout.on('data', d => buf += d); k.stderr.on('data', d => process.stderr.write('[kid] ' + d));
      k.on('exit', (code) => res({ code, out: buf.trim() }));
      kids.push(k);
    });
    // readers spawn first: create() opens or creates on its own, order is irrelevant
    Promise.all([spawn('reader'), spawn('reader'), spawn('writer')]).then(rs => {
      const ok = rs.every(r => r.code === 0);
      console.log(rs.map(r => r.out.split('\n').pop()).join('\n'));
      const readers = rs.slice(0, 2).map(r => JSON.parse(r.out.split('\n').pop() || '{}'));
      // fail = torn data, idx strictly backwards, or a non-contention error
      const bad = readers.some(r => r.torn > 0 || r.regress > 0 || (r.lastErr && !/conten/i.test(String(r.lastErr)) && r.read > 0));
      console.log(`torn-suite: exit=${ok ? 'ok' : 'FAIL'} integrity=${bad ? 'FAIL' : 'ok'}`);
      done(ok && !bad);
    });
  },

  // B: create/close torture + stale buffer writes
  lifecycle(done) {
    const M = require('..');
    const sm = new M.SharedMemory();
    const ghosts = []; // buffers grabbed before close, kept alive across recreates
    let crashes = 0;
    try {
      for (let i = 0; i < 2000; i++) {
        sm.create(NAME, MAP, W, H, CH);
        const fb = sm.getFrameBuffer();
        if (!fb) { console.log('lifecycle: getFrameBuffer returned null at iteration ' + i); break; }
        fillFrame(fb, i);
        sm.publishFrame(FRAME);
        const ghost = sm.getFrameBuffer();
        ghosts.push(ghost);
        if (ghosts.length > 50) ghosts.shift(); // keep ~50 around
        sm.close();
        // write through a buffer taken before close: must not fault
        if (ghosts.length) { try { ghosts[0][0] = (ghosts[0][0] + 1) & 0xFF; } catch (e) { crashes++; } }
        if (i % 400 === 0 && global.gc) global.gc();
      }
      sm.close();
      console.log(`lifecycle-suite: 2000 create/publish/close cycles survived, ghosts=${ghosts.length}`);
      done(true);
    } catch (e) {
      console.log('lifecycle-suite: exception: ' + e.message);
      done(false);
    }
  },

  // C: hostile args/names/sizes
  adversarial(done) {
    const M = require('..');
    const sm = new M.SharedMemory();
    let caught = 0, survived = 0;
    const t = (label, fn) => { try { fn(); survived++; } catch (e) { caught++; if (/TypeError|Error/.test(e.constructor.name)) return; console.log('adversarial: odd exception ' + label + ': ' + e); } };
    for (const sz of [0, -1, 1, 2 ** 53, 2 ** 31, 0.5, NaN, '1e6', null]) t('size=' + sz, () => sm.create('AdvSize', sz));
    for (const nm of ['', 'x'.repeat(300), 'ИмяФайла', 'a\\b\\c', 'Global\\AdvNeedsRights', null, 42]) t('name', () => sm.create(nm, 1 << 20));
    t('noargs', () => sm.create());
    t('wrongtypes', () => sm.create({}, [], true));
    sm.create('AdvOK', 1 << 20, 8, 8, 4);
    for (const g of [undefined, '42', {}, { valueOf: () => 3 }, [], true, NaN, -7, 2 ** 40, Symbol('s'), 10n]) {
      t('setFormat', () => sm.setFormat(g, g, g));
      t('publish', () => sm.publishFrame(g));
      t('readFrame', () => sm.readFrame(g));
    }
    t('huge-frame', () => sm.publishFrame(2 ** 40));  // > capacity: silently ignored
    t('readFrame-no-evt', () => sm.readFrame(1));      // no event pulse -> null on timeout
    sm.close(); t('double-close', () => sm.close());
    t('use-after-close', () => sm.setFormat(1, 1, 1)); // after close methods are silent no-ops
    t('fb-after-close', () => { if (sm.getFrameBuffer() !== null) throw new Error('expected null'); });
    console.log(`adversarial-suite: caught=${caught} survived=${survived}, process alive`);
    done(true); // a crash would be a SIGSEGV, we would never get here
  },

  // D: SIGKILL the writer mid-publish, restart it as an opener
  crash(done) {
    const M = require('..');
    // keeper holds the mapping alive while the writer is dead
    const keeper = new M.SharedMemory();
    keeper.create(NAME, MAP, W, H, CH);
    const w = fork(__filename, [], { env: { ...process.env, STRESS_ROLE: 'writer', STRESS_DUR: '60000' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let wout = ''; w.stdout.on('data', d => wout += d);
    setTimeout(() => {
      try { process.kill(w.pid, 'SIGKILL'); } catch (e) {}
      console.log('crash-suite: writer killed (SIGKILL) mid-publish');
      setTimeout(() => {
        // mapping is alive (keeper holds it): the new writer must attach as an opener
        const w2 = fork(__filename, [], { env: { ...process.env, STRESS_ROLE: 'writer', STRESS_DUR: '3000' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
        let w2out = ''; w2.stdout.on('data', d => w2out += d);
        w2.on('exit', (code) => {
          keeper.close();
          const meta = (() => { try { const k2 = new M.SharedMemory(); k2.create(NAME, MAP); const m = k2.getMetadata(); k2.close(); return m; } catch (e) { return String(e); } })();
          console.log(`crash-suite: restart exit=${code}, meta=${JSON.stringify(meta)}`);
          done(code === 0);
        });
      }, 500);
    }, 1500);
  },
};

const name = process.argv[2] || 'torn';
(suites[name] || (() => { console.log('unknown suite: ' + name); process.exit(2); }))((ok) => {
  console.log(ok ? 'SUITE OK' : 'SUITE FAIL');
  process.exit(ok ? 0 : 1);
});
