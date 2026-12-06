{
  "targets": [
    {
      "target_name": "shared_memory",
      "sources": [ "src/shared_memory_image.cc" ],
      "include_dirs": [ "node_modules/node-addon-api" ],
      "defines": [ "NAPI_DISABLE_CPP_EXCEPTIONS", "NAPI_VERSION=8" ],
      "cflags_cc": [ "-std=c++17" ],
      "msvs_settings": {
        "VCCLCompilerTool": {
          "AdditionalOptions": [ "/std:c++17" ],
          "ExceptionHandling": 1
        }
      }
    }
  ]
}
