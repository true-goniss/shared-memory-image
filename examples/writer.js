// Publishes a moving gradient into the "MySharedMemory" mapping at ~30 fps.
// Run examples/reader.js in another terminal to watch it.
'use strict';
const { SharedMemory } = require('..');

const W = 320, H = 240, CH = 4;
const FRAME = W * H * CH;

const sm = new SharedMemory();
sm.create('smi-demo', FRAME + 65536, W, H, CH);

const frame = Buffer.alloc(FRAME);
let t = 0;

console.log(`publishing ${W}x${H}x${CH} ... Ctrl+C to stop`);
setInterval(() => {
  for (let y = 0; y < H; y++) {
    const row = y * W * CH;
    for (let x = 0; x < W; x++) {
      const i = row + x * CH;
      frame[i] = (x + t) & 0xFF;
      frame[i + 1] = (y + t) & 0xFF;
      frame[i + 2] = ((x ^ y) + t) & 0xFF;
      frame[i + 3] = 255;
    }
  }
  // publishRaw copies the frame INSIDE the seqlock section: readers never
  // get a torn frame, even at full speed
  sm.publishRaw(frame, FRAME);
  t++;
}, 33);
