// Micro benchmark for the addon. Usage: node test/bench.js [e2e]
// Paths: publishRaw (sealed payload copy), publishFrame (header only),
// the legacy JS-copy combo, getFrameBuffer (cached external Buffer),
// readFrame / readFrameInto, setFormat, getMetadata.
// "e2e": writer + reader in separate processes, max fps.
'use strict';
const { fork } = require('child_process');

const M = require('..');

const W = 960, H = 540, CH = 4, FRAME = W * H * CH; // a real-size 2 MB frame
const NAME = 'BenchSHM';

function bench(label, iters, fn, setup) {
  for (let i = 0; i < Math.max(50, iters / 20) | 0; i++) { if (setup) setup(); fn(i); } // warmup
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < iters; i++) fn(i);
  const ns = Number(process.hrtime.bigint() - t0) / iters;
  const us = ns / 1000;
  const mbps = FRAME / (ns / 1000) / 1024 / 1024; // only meaningful for whole-frame ops
  console.log(`${label.padEnd(46)} ${us.toFixed(2).padStart(9)} us/op${/publish|read|copy/.test(label) ? '  ' + mbps.toFixed(0).padStart(5) + ' MB/s' : ''}`);
  return us;
}

// ---------- e2e writer (forked; skips the solo part) ----------
if (process.env.ROLE === 'e2e-writer') {
  const smw = new M.SharedMemory();
  smw.create(NAME, FRAME + 65536, W, H, CH);
  const buf = Buffer.alloc(FRAME, 0xCD);
  const cadence = +(process.env.E2E_CADENCE || 0); // 0 = no pauses, 60 = a realistic 16ms gap
  const period = cadence > 0 ? 1000 / cadence : 0;
  const t0 = Date.now(); let n = 0; let next = t0;
  while (Date.now() - t0 < 10000) {
    smw.publishRaw(buf, FRAME); n++;
    if (period) { next += period; const d = next - Date.now(); if (d > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, d); }
  }
  if (process.send) process.send({ e2eWriterFps: +(n / 10).toFixed(0) });
  process.exit(0);
}

// ---------- solo mode ----------
if (process.argv[2] !== 'e2e') {
const sm = new M.SharedMemory();
sm.create(NAME, FRAME + 65536, W, H, CH);
const local = Buffer.alloc(FRAME, 0xAB);
const fb = sm.getFrameBuffer();

console.log(`frame ${W}x${H}x${CH} = ${(FRAME / 1048576).toFixed(1)} MB, node ${process.version}\n`);

bench('publishRaw (2MB memcpy inside seqlock)', 2000, () => sm.publishRaw(local, FRAME));
bench('publishFrame (header + event only)', 50000, () => sm.publishFrame(FRAME));
bench('legacy: fb.set (JS copy) + publishFrame', 2000, () => { fb.set(local); sm.publishFrame(FRAME); });
bench('getFrameBuffer (cached external Buffer)', 100000, () => sm.getFrameBuffer());
bench('getCapacity', 100000, () => sm.getCapacity());
bench('setFormat', 50000, () => sm.setFormat(W, H, CH));
bench('getMetadata', 50000, () => sm.getMetadata());
bench('readFrame (2MB deep copy, event + check)', 2000, () => { sm.publishFrame(FRAME); sm.readFrame(100); });
{
  const dst = Buffer.alloc(FRAME);
  bench('readFrameInto (reused buffer)', 2000, () => { sm.publishFrame(FRAME); sm.readFrameInto(dst, 100); });
}

// GC pressure of getFrameBuffer: 200k calls, time + heap delta, no GC in the loop
if (global.gc) {
  global.gc();
  const before = process.memoryUsage().heapUsed;
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 200000; i++) sm.getFrameBuffer();
  const dt = Number(process.hrtime.bigint() - t0) / 1e6;
  const churn = (process.memoryUsage().heapUsed - before) / 1048576;
  console.log(`getFrameBuffer x200k: ${dt.toFixed(0)} ms, heap delta ${churn.toFixed(1)} MB (no GC in the loop)`);
}
sm.close();
console.log('\nSOLO OK');
process.exit(0);
}

// ---------- e2e: forked writer vs a reader here ----------
async function e2eRun(cadence, label) {
  let writerFps = '?';
  const w = fork(__filename, [], { env: { ...process.env, ROLE: 'e2e-writer', E2E_CADENCE: String(cadence) }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  w.on('message', m => { if (m && m.e2eWriterFps) writerFps = m.e2eWriterFps; });
  const smr = new M.SharedMemory();
  smr.create(NAME, FRAME + 65536, W, H, CH);
  const t0 = Date.now(); let frames = 0, contended = 0;
  while (Date.now() - t0 < 10000) {
    try {
      const f = smr.readFrame(100);
      if (f) frames++;
    } catch (e) { if (/conten/i.test(String(e))) contended++; }
  }
  await new Promise(r => { w.on('exit', r); setTimeout(() => { w.kill(); setTimeout(r, 500); }, 2000); });
  console.log(`e2e ${label}: writer ~${writerFps} fps, reader ${Math.round(frames / 10)} fps (${contended} contention refusals)`);
  smr.close();
}

if (process.argv[2] === 'e2e') {
  (async () => {
    await e2eRun(0, 'writer at full speed (saturation)');
    await e2eRun(60, 'writer at 60 Hz (16ms gaps)');
    process.exit(0);
  })();
}
