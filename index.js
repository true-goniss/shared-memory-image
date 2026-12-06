'use strict';

// the package ships a prebuilt win32-x64 N-API binary: no compiler needed on
// install. node-gyp-build compiles from source only if the prebuild is absent
const binding = require('node-gyp-build')(__dirname);

module.exports = binding;
