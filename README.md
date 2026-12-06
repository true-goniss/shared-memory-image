# shared-memory-image

<img width="325" height="603" alt="demo" src="https://github.com/user-attachments/assets/85acbbbb-6a5d-47c9-8d21-bb1eec3889b0" />

Cross-process RGBA frame exchange for Node.js on Windows: one named shared-memory
mapping, seqlock-protected frames, named-event notifications.

- **no torn frames** — the payload copy happens inside the seqlock section
  (`publishRaw`), a reader either gets a whole frame or retries
- **zero-copy** for writers (`getFrameBuffer`), **zero-alloc** for readers
  (`readFrameInto`)
- **open-or-create** semantics: any process, any start order
- **language-agnostic wire contract** — in production the same mapping is read
  by a C# WinForms viewer and a C++ game plugin
- hardened by a multi-process stress suite: frame integrity under load,
  create/close torture, hostile arguments, writer SIGKILL mid-publish

Windows only, Node >= 18. Native addon (N-API), builds from source on install.

## Install

```bat
npm install shared-memory-image
```

Ships a prebuilt win32-x64 N-API binary — **no compiler needed on install**,
and the same binary runs on any Node >= 18. Compiling from source happens only
as a fallback (requires the Visual Studio "Desktop development with C++"
workload).

## Quick start

```js
// writer.js — publish a gradient at ~30 fps
const { SharedMemory } = require('shared-memory-image');
const W = 320, H = 240, FRAME = W * H * 4;

const sm = new SharedMemory();
sm.create('smi-demo', FRAME + 65536, W, H, 4);
const frame = Buffer.alloc(FRAME);
let t = 0;
setInterval(() => {
  for (let i = 0; i < FRAME; i += 4) {
    frame[i] = (i + t) & 0xFF; frame[i + 3] = 255;
  }
  sm.publishRaw(frame, FRAME); // sealed publish: no torn frames, ever
  t++;
}, 33);
```

```js
// reader.js — attach and count fps (run in another terminal)
const { SharedMemory } = require('shared-memory-image');
const sm = new SharedMemory();
sm.create('smi-demo', 8 * 1024 * 1024); // opens the existing mapping
const dst = Buffer.alloc(sm.getCapacity());
let frames = 0, last = Date.now();
(function loop() {
  if (sm.readFrameInto(dst, 500) !== null) frames++;
  if (Date.now() - last >= 1000) { console.log(frames + ' fps'); frames = 0; last = Date.now(); }
  setImmediate(loop);
})();
```

Start order does not matter: `create()` opens an existing mapping when the name
is taken, otherwise creates it. Working examples with pixel patterns:
[examples/](examples/).

## API — `new SharedMemory()`

| Method | Returns | Notes |
|---|---|---|
| `create(name, size, [w, h, ch])` | `'ok'` | opens the existing mapping, else creates it; `size` matters only to the creator |
| `getFrameBuffer()` | `Buffer` \| `null` | zero-copy view of the whole data area; **cached** — same object per mapping; the mapping stays mapped while the buffer exists, even after `close()` |
| `publishRaw(src, [bytes])` | `true` | **sealed publish**: native memcpy of the frame inside the seqlock section |
| `publishFrame(bytes)` | `true` | header-only publish for data written through `getFrameBuffer()`; the payload is NOT seqlock-protected (legacy pattern) |
| `readFrame([timeoutMs])` | `Buffer` \| `null` | deep copy; `null` on timeout; throws `"ReadFrame contention"` after 10 torn retries |
| `readFrameInto(dst, [timeoutMs])` | `bytes` \| `null` | same contract, copies into a caller-reused buffer — zero allocations per frame |
| `setFormat(w, h, ch)` | `true` | updates header geometry, pulses the event |
| `getMetadata()` | `object` | `{ width, height, channels, frame_index }` |
| `getCapacity()` | `number` | data-area size in bytes |
| `close()` | `true` | releases the mapping; the actual unmap waits until the last zero-copy buffer is GC'd, so stale writes never crash |

Arguments follow V8 `ToNumber` coercion (`"42"` -> `42`, `undefined` -> `0`);
hostile inputs throw or no-op, they never crash the process.

## Concurrency model

The header carries a seqlock. `publishRaw` wraps *payload + header* in one
seqlock section; readers copy the frame and re-check the sequence — changed
means a concurrent publish, so they retry (up to 10 times) and then throw
instead of returning a torn frame. Every `publishRaw`/`publishFrame`/`setFormat`
pulses a named auto-reset event (one waiter wakes per pulse), which is what
`readFrame` waits on.

## Wire contract (read the mapping from any language)

Header at offset 0, packed, little-endian; pixels start at offset **128**
(header padded to 64-byte alignment). Pixel format: RGBA bytes.

```
offset  size  field
0       4     magic 'SHDM' (0x5348444D)
4       4     version (1)
8       4     seq          // seqlock: odd = write in progress
12      4     width
16      4     height
20      4     channels
24      4     frame_size   // bytes of the current frame
28      8     frame_index  // monotonic
36      8     mapping_size
44      48    reserved
```

Event: `Global\SHM_EV_<name>` (fallback `Local\SHM_EV_<name>`), auto-reset.
External reader algorithm: open the mapping (`OpenFileMappingA`), wait on the
event or poll `frame_index`, skip while `seq` is odd, copy the frame, re-check
`seq` — changed means retry.

## Performance

Sandy Bridge laptop CPU (2011), 2 MB frames (960x540x4), measured 2026-12 —
modern hardware will be faster:

| Path | Cost |
|---|---|
| `publishRaw` | ~0.9 ms/frame (~2.3 GB/s) |
| `readFrameInto` | ~0.9 ms/frame |
| `publishFrame` / `setFormat` | ~4 us |
| `getFrameBuffer` (cached) | ~1 us |
| e2e, writer at 60 Hz | reader follows at 58 fps, 0 torn frames |

## Development

```bat
npm test          &&:: API smoke
npm run stress    &&:: torn | lifecycle | adversarial | crash suites
npm run bench     &&:: micro benchmarks, "e2e" for the two-process mode
```

## License

Apache-2.0
