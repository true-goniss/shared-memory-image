// Reads frames from "MySharedMemory" and reports fps.
// One destination buffer is reused: readFrameInto allocates nothing per frame.
'use strict';
const { SharedMemory } = require('..');

const sm = new SharedMemory();
sm.create('smi-demo', 8 * 1024 * 1024); // opens the existing mapping

const meta = sm.getMetadata();
console.log(`attached: ${meta.width}x${meta.height} ch=${meta.channels}`);
const dst = Buffer.alloc(sm.getCapacity());

let frames = 0;
let last = Date.now();
let lastBytes = 0;

(function loop() {
  const n = sm.readFrameInto(dst, 500);
  if (n !== null) { frames++; lastBytes = n; }
  const now = Date.now();
  if (now - last >= 1000) {
    console.log(`${frames} fps, frame = ${lastBytes} bytes${n === null ? ' (waiting for a writer...)' : ''}`);
    frames = 0;
    last = now;
  }
  setImmediate(loop);
})();
