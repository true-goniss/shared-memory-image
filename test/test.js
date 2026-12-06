/*
  Smoke test for the whole API surface.
  Run: npm test
*/
const assert = require('assert');
const { SharedMemory } = require('..');

const MAP = 'smi-test';

const a = new SharedMemory();
assert.strictEqual(a.create(MAP, 64 * 1024, 16, 16, 4), 'ok');

// zero-copy view: cached per mapping, full data capacity
const fb = a.getFrameBuffer();
assert.ok(Buffer.isBuffer(fb), 'getFrameBuffer must return a Buffer');
assert.strictEqual(fb.length, a.getCapacity());
assert.strictEqual(a.getFrameBuffer(), fb, 'getFrameBuffer is cached per mapping');

// sealed publish -> read back a pattern
const src = Buffer.from(fb);
for (let i = 0; i < 1024; i++) src[i] = i & 0xff;
assert.strictEqual(a.publishRaw(src, 1024), true);
a.publishFrame(1024); // pulse the event for the reader below
const frame = a.readFrame(1000);
assert.ok(Buffer.isBuffer(frame), 'readFrame must return a Buffer');
assert.strictEqual(frame.length, 1024);
for (let i = 0; i < 1024; i++) assert.strictEqual(frame[i], i & 0xff, `byte ${i} mismatch`);
// deep copy: mutating the result must not alias the mapping
frame[0] = 0xff;
assert.strictEqual(fb[0], 0, 'readFrame must return a copy, not a view');

// zero-alloc read: same bytes as readFrame
a.publishRaw(src, 1024);
const dst = Buffer.alloc(1024);
assert.strictEqual(a.readFrameInto(dst, 1000), 1024);
for (let i = 0; i < 1024; i++) assert.strictEqual(dst[i], i & 0xff);

// second instance attaches to the existing mapping (open, not create)
const b = new SharedMemory();
assert.strictEqual(b.create(MAP, 64 * 1024, 16, 16, 4), 'ok');
const meta = b.getMetadata();
assert.strictEqual(meta.width, 16);
assert.strictEqual(meta.height, 16);
assert.strictEqual(meta.channels, 4);

// setFormat bumps the seqlock and wakes readers
a.setFormat(32, 8, 4);
assert.strictEqual(b.getMetadata().width, 32);
assert.strictEqual(b.getMetadata().height, 8);

// readFrame with no pending event pulse returns null on timeout
// (setFormat pulses too, so drain first)
b.readFrame(50);
assert.strictEqual(b.readFrame(10), null);

// hostile args must not crash the process (V8 ToNumber coercion semantics)
for (const g of [undefined, null, '42', {}, { valueOf: () => 7 }, [], true, NaN, -5, Symbol('s'), 10n]) {
  try { a.setFormat(g, g, g); } catch (e) { /* thrown is fine, crash is not */ }
  try { a.publishFrame(g); } catch (e) { /* ditto */ }
  try { a.publishRaw(g, g); } catch (e) { /* ditto */ }
}

// close: no-op second close, silent methods, null frame buffer after
a.close();
assert.strictEqual(a.close(), true);
a.setFormat(1, 1, 1); // silent, base is gone
assert.strictEqual(a.getFrameBuffer(), null);
b.close();

console.log('test: OK');
