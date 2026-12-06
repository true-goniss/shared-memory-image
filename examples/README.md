# Examples

Two-process demo of the library:

```bat
:: terminal 1
node examples\writer.js

:: terminal 2
node examples\reader.js
```

The writer fills a 320x240 RGBA gradient and publishes it at ~30 fps;
the reader attaches to the same named mapping and reports fps.
`reader.js` keeps running through writer restarts: the mapping survives
while at least one process holds it.

Start order does not matter: `create()` opens an existing mapping when
it is already there, and creates it otherwise.
