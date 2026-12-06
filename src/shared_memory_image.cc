/*
     (c) 2025-2026

    https://github.com/true-goniss/shared-memory-image

    Windows shared-memory RGBA frame exchange.
    N-API (node-addon-api, NAPI_VERSION 8, no C++ exceptions).
    Concurrency: shared header + seqlock + named auto-reset event.
*/

#include <napi.h>
#include <Windows.h>
#include <cstdint>
#include <cmath>
#include <cstring>
#include <string>
#include <emmintrin.h> // _mm_pause()

#define SHARED_MAGIC 0x5348444D

// helper: portable 64-bit atomic increment
static inline uint64_t AtomicIncrement64(volatile LONG64* p) {
#if defined(_WIN64)
    return InterlockedIncrement64(p);
#else
    // 32-bit: implement via CAS loop using InterlockedCompareExchange64
    LONG64 oldval, newval;
    do {
        oldval = *p;
        newval = oldval + 1;
    } while (InterlockedCompareExchange64(p, newval, oldval) != oldval);
    return static_cast<uint64_t>(newval);
#endif
}

// args come from JS and can be anything; As<Napi::Number>() is an unchecked
// cast, so coerce first like V8 ToNumber did ("42" -> 42, undefined -> 0)
static inline double CoerceNumber(const Napi::Value& v) {
    napi_env env = v.Env();
    if (v.IsNumber()) return v.As<Napi::Number>().DoubleValue();
    napi_value num = nullptr;
    if (napi_coerce_to_number(env, v, &num) != napi_ok) {
        // Symbol/BigInt throw under V8 too; clear the pending exception, NaN
        napi_value pending = nullptr;
        napi_get_and_clear_last_exception(env, &pending);
        return NAN;
    }
    double d = 0.0;
    if (napi_get_value_double(env, num, &d) != napi_ok) return 0.0;
    return d;
}

static inline int64_t ToInt64(const Napi::Value& v) {
    double d = CoerceNumber(v);
    if (std::isnan(d) || d <= 0.0) return 0;
    if (d >= 9.007199254740991e15) return (int64_t)9.007199254740991e15;
    return (int64_t)d;
}

// Shared header layout (wire contract: do not change)
#pragma pack(push,1)
struct SharedHeader {
  uint32_t magic;        // 0x5348444D 'SHDM'
  uint32_t version;      // 1
  volatile LONG seq;     // sequence counter (seqlock)
  uint32_t width;
  uint32_t height;
  uint32_t channels;
  uint32_t frame_size;   // bytes of current frame
  uint64_t frame_index;  // ever increasing frame counter
  uint64_t mapping_size; // total mapping size
  uint8_t reserved[48];
};
#pragma pack(pop)

static const size_t HEADER_SIZE = ((sizeof(SharedHeader) + 63) / 64) * 64;

// external Buffers handed to JS point into this mapping; real UnmapViewOfFile
// waits until the owner retires it and the last Buffer is finalized, so stale
// Buffer writes land in mapped memory instead of crashing
struct MappingRef {
  void* base = nullptr;
  HANDLE hMap = nullptr;
  size_t mapSize = 0;
  volatile LONG bufCount = 0;
  bool retired = false;
};

static void MappingRefRelease(MappingRef* ref) {
  if (!ref) return;
  if (InterlockedDecrement(&ref->bufCount) == 0 && ref->retired) {
    // owner is gone and this was the last live Buffer: safe to unmap now
    if (ref->base) UnmapViewOfFile(ref->base);
    if (ref->hMap) CloseHandle(ref->hMap);
    delete ref;
  }
}

// mapping owns the memory, the finalizer only drops its refcount
static void BufferFinalize(napi_env /*env*/, void* /*data*/, void* hint) {
  MappingRefRelease(static_cast<MappingRef*>(hint));
}

class SharedMemory : public Napi::ObjectWrap<SharedMemory> {
public:
  static Napi::Object Init(Napi::Env env, Napi::Object exports);
  explicit SharedMemory(const Napi::CallbackInfo& info);
  ~SharedMemory();

private:
  // Methods mapped to JS
  Napi::Value Create(const Napi::CallbackInfo& info);
  Napi::Value SetFormat(const Napi::CallbackInfo& info);
  Napi::Value GetFrameBuffer(const Napi::CallbackInfo& info);
  Napi::Value GetCapacity(const Napi::CallbackInfo& info);
  Napi::Value PublishFrame(const Napi::CallbackInfo& info);
  Napi::Value PublishRaw(const Napi::CallbackInfo& info);
  Napi::Value ReadFrame(const Napi::CallbackInfo& info);
  Napi::Value ReadFrameInto(const Napi::CallbackInfo& info);
  Napi::Value Close(const Napi::CallbackInfo& info);
  Napi::Value GetMetadata(const Napi::CallbackInfo& info);

  // Internal helpers
  SharedHeader* headerPtr() { return reinterpret_cast<SharedHeader*>((uint8_t*)base_); }
  void* dataPtr() { return (uint8_t*)base_ + HEADER_SIZE; }
  size_t dataCapacity() { return ref_ && ref_->mapSize > HEADER_SIZE ? ref_->mapSize - HEADER_SIZE : 0; }
  void RetireMapping();

  // Member variables
  MappingRef* ref_ = nullptr;   // owns the mapping, may outlive this instance
  void* base_ = nullptr;        // == ref_->base, null after close()
  HANDLE hEvent_ = nullptr;
  std::string eventName_;

  // same JS object per mapping: getFrameBuffer sits on the compositor hot path
  // (every frame), a fresh Buffer + finalizer per call would spam the GC
  napi_env env_ = nullptr;
  napi_ref bufRef_ = nullptr;
};

// --- Implementation ---

SharedMemory::SharedMemory(const Napi::CallbackInfo& info)
  : Napi::ObjectWrap<SharedMemory>(info) {
  env_ = info.Env();
}

SharedMemory::~SharedMemory() {
  RetireMapping();
  if (hEvent_) CloseHandle(hEvent_);
}

void SharedMemory::RetireMapping() {
  // drop our strong ref; its finalizer releases bufCount when GC collects it
  if (bufRef_ && env_) { napi_delete_reference(env_, bufRef_); bufRef_ = nullptr; }
  MappingRef* ref = ref_;
  ref_ = nullptr;
  base_ = nullptr;
  if (!ref) return;
  ref->retired = true;
  // no live Buffers left: free right here, otherwise the last finalizer will
  if (ref->bufCount == 0) {
    if (ref->base) UnmapViewOfFile(ref->base);
    if (ref->hMap) CloseHandle(ref->hMap);
    delete ref;
  }
}

Napi::Object SharedMemory::Init(Napi::Env env, Napi::Object exports) {
  Napi::Function func = DefineClass(env, "SharedMemory", {
    InstanceMethod("create", &SharedMemory::Create),
    InstanceMethod("setFormat", &SharedMemory::SetFormat),
    InstanceMethod("getFrameBuffer", &SharedMemory::GetFrameBuffer),
    InstanceMethod("getCapacity", &SharedMemory::GetCapacity),
    InstanceMethod("publishFrame", &SharedMemory::PublishFrame),
    InstanceMethod("publishRaw", &SharedMemory::PublishRaw),
    InstanceMethod("readFrame", &SharedMemory::ReadFrame),
    InstanceMethod("readFrameInto", &SharedMemory::ReadFrameInto),
    InstanceMethod("close", &SharedMemory::Close),
    InstanceMethod("getMetadata", &SharedMemory::GetMetadata),
  });

  exports.Set("SharedMemory", func);
  return exports;
}

// --- Method Implementations ---

Napi::Value SharedMemory::Create(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 2 || !info[0].IsString() || !info[1].IsNumber()) {
    Napi::TypeError::New(env, "Args: name, size").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  // cleanup if already opened (unmap may be deferred, see MappingRef)
  RetireMapping();

  std::string mapName = info[0].As<Napi::String>().Utf8Value();
  uint64_t requestedSize = (uint64_t)ToInt64(info[1]);

  uint32_t width = 0, height = 0, channels = 0;
  if (info.Length() >= 5) {
    width    = (uint32_t)ToInt64(info[2]);
    height   = (uint32_t)ToInt64(info[3]);
    channels = (uint32_t)ToInt64(info[4]);
  }

  HANDLE hMap = OpenFileMappingA(FILE_MAP_ALL_ACCESS, FALSE, mapName.c_str());
  bool isCreator = false;

  if (!hMap) {
    DWORD sizeLow = static_cast<DWORD>(requestedSize & 0xFFFFFFFF);
    DWORD sizeHigh = static_cast<DWORD>((requestedSize >> 32) & 0xFFFFFFFF);
    hMap = CreateFileMappingA(INVALID_HANDLE_VALUE, nullptr, PAGE_READWRITE, sizeHigh, sizeLow, mapName.c_str());
    if (!hMap) {
      Napi::Error::New(env, "CreateFileMapping failed").ThrowAsJavaScriptException();
      return env.Undefined();
    }
    isCreator = true;
  }

  void* base = MapViewOfFile(hMap, FILE_MAP_ALL_ACCESS, 0, 0, 0);
  if (!base) {
    CloseHandle(hMap);
    Napi::Error::New(env, "MapViewOfFile failed").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  MEMORY_BASIC_INFORMATION mbi;
  VirtualQuery(base, &mbi, sizeof(mbi));

  MappingRef* ref = new MappingRef();
  ref->base = base;
  ref->hMap = hMap;
  ref->mapSize = mbi.RegionSize;
  ref_ = ref;
  base_ = base;

  // Event setup
  eventName_ = "Global\\SHM_EV_" + mapName;
  hEvent_ = OpenEventA(SYNCHRONIZE | EVENT_MODIFY_STATE, FALSE, eventName_.c_str());
  if (!hEvent_) {
    eventName_ = "Local\\SHM_EV_" + mapName;
    hEvent_ = CreateEventA(nullptr, FALSE, FALSE, eventName_.c_str());
  }

  if (isCreator) {
    // Initialize header
    SharedHeader* hdr = headerPtr();
    ZeroMemory(hdr, sizeof(SharedHeader));
    hdr->magic = SHARED_MAGIC;
    hdr->version = 1;
    hdr->width = width;
    hdr->height = height;
    hdr->channels = channels;
    hdr->mapping_size = ref->mapSize;
  }

  return Napi::String::New(env, "ok");
}

Napi::Value SharedMemory::SetFormat(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (!base_) return env.Undefined();

  uint32_t w = (uint32_t)ToInt64(info[0]);
  uint32_t h = (uint32_t)ToInt64(info[1]);
  uint32_t c = (uint32_t)ToInt64(info[2]);

  SharedHeader* hdr = headerPtr();
  InterlockedIncrement(&hdr->seq);
  MemoryBarrier();
  hdr->width = w; hdr->height = h; hdr->channels = c;
  MemoryBarrier();
  InterlockedIncrement(&hdr->seq);

  if (hEvent_) SetEvent(hEvent_);
  return Napi::Boolean::New(env, true);
}

Napi::Value SharedMemory::GetFrameBuffer(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (!ref_ || !base_ || dataCapacity() == 0) {
    return env.Null();
  }

  // hot path: same JS object until the mapping retires
  napi_value cached = nullptr;
  if (bufRef_ && napi_get_reference_value(env, bufRef_, &cached) == napi_ok && cached) {
    return Napi::Value(env, cached);
  }

  // zero-copy view; the Buffer keeps the mapping alive through bufCount
  InterlockedIncrement(&ref_->bufCount);
  napi_value result = nullptr;
  napi_status status = napi_create_external_buffer(
      env, dataCapacity(), dataPtr(), BufferFinalize, ref_, &result);
  if (status != napi_ok || !result) {
    MappingRefRelease(ref_);
    return env.Null();
  }
  if (napi_create_reference(env, result, 1, &bufRef_) != napi_ok) {
    bufRef_ = nullptr; // cache is an optimization, running without it is fine
  }
  return Napi::Value(env, result);
}

Napi::Value SharedMemory::GetCapacity(const Napi::CallbackInfo& info) {
  return Napi::Number::New(info.Env(), (double)dataCapacity());
}

Napi::Value SharedMemory::PublishFrame(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (!base_) return env.Undefined();

  uint32_t frameBytes = (uint32_t)ToInt64(info[0]);
  if (frameBytes > dataCapacity()) return env.Undefined();

  SharedHeader* hdr = headerPtr();
  InterlockedIncrement(&hdr->seq); // Start write
  MemoryBarrier();

  hdr->frame_size = frameBytes;
  AtomicIncrement64((volatile LONG64*)&hdr->frame_index);

  MemoryBarrier();
  InterlockedIncrement(&hdr->seq); // End write

  if (hEvent_) SetEvent(hEvent_);
  return Napi::Boolean::New(env, true);
}

// payload copy must sit INSIDE the seqlock section: with plain publishFrame
// the data lands in shm outside it, and a reader deep-copying the frame
// mid-rewrite gets a torn frame
Napi::Value SharedMemory::PublishRaw(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (!ref_ || !base_) return env.Undefined();

  size_t capacity = dataCapacity();
  if (capacity == 0) return env.Undefined();

  napi_value src = info[0];
  bool isTyped = false;
  if (src == nullptr || napi_is_typedarray(env, src, &isTyped) != napi_ok || !isTyped)
    return env.Undefined();
  size_t srcLen = 0; void* srcData = nullptr;
  if (napi_get_typedarray_info(env, src, nullptr, &srcLen, &srcData, nullptr, nullptr) != napi_ok)
    return env.Undefined();
  uint8_t* srcPtr = static_cast<uint8_t*>(srcData); // view start, byte_offset already applied

  uint64_t want = (uint64_t)ToInt64(info[1]);
  size_t frameBytes = want == 0 ? srcLen : (size_t)want;
  if (frameBytes > srcLen) frameBytes = srcLen;
  if (frameBytes > capacity) frameBytes = capacity;

  SharedHeader* hdr = headerPtr();
  InterlockedIncrement(&hdr->seq); // Start write
  MemoryBarrier();

  memcpy(dataPtr(), srcPtr, frameBytes);
  hdr->frame_size = (uint32_t)frameBytes;
  AtomicIncrement64((volatile LONG64*)&hdr->frame_index);

  MemoryBarrier();
  InterlockedIncrement(&hdr->seq); // End write

  if (hEvent_) SetEvent(hEvent_);
  return Napi::Boolean::New(env, true);
}

Napi::Value SharedMemory::ReadFrame(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (!base_) {
    Napi::Error::New(env, "Not connected").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  DWORD timeout = INFINITE;
  if (info.Length() > 0 && info[0].IsNumber()) {
    timeout = (DWORD)info[0].As<Napi::Number>().Int64Value();
  }

  // Wait for event (sleeping wait)
  if (hEvent_) {
    if (WaitForSingleObject(hEvent_, timeout) == WAIT_TIMEOUT) {
      return env.Null();
    }
  }

  SharedHeader* hdr = headerPtr();
  uint32_t startSeq, endSeq;
  uint32_t frameBytes;
  const int MAX_RETRIES = 10;
  int retries = 0;

  // Seqlock read loop with spin-wait
  int spinCount = 0;
  const int SPIN_LIMIT = 2000; // Cycles to spin before yielding

  do {
    if (retries++ > MAX_RETRIES) {
       Napi::Error::New(env, "ReadFrame contention").ThrowAsJavaScriptException();
       return env.Undefined();
    }

    startSeq = hdr->seq;

    // if seq number is odd, then write is in progress, waiting...
    if (startSeq & 1) {
        if (spinCount < SPIN_LIMIT) {
            spinCount++;
            _mm_pause();
            continue;
        } else {
            Sleep(0);    // if waited too long
            spinCount = 0;
            continue;
        }
    }

    MemoryBarrier();
    frameBytes = hdr->frame_size;
    if (frameBytes > dataCapacity()) frameBytes = 0;

    // Copying data (deep copy)
    napi_value outBuf = nullptr;
    napi_status status;
    if (frameBytes > 0) {
      status = napi_create_buffer_copy(env, frameBytes, dataPtr(), nullptr, &outBuf);
    } else {
      status = napi_create_buffer(env, 0, nullptr, &outBuf);
    }
    if (status != napi_ok || !outBuf) {
      return env.Null();
    }

    MemoryBarrier();
    endSeq = hdr->seq;

    if (startSeq == endSeq) {
       // Read successfully
       return Napi::Value(env, outBuf);
    }

    // if seq was changed when reading, then image tearing happened, trying again
    // Reset spin count to try eagerly again
    spinCount = 0;

  } while (true);
}

// zero-alloc readFrame for consumers that keep one reusable buffer: readFrame
// allocates a 2MB Buffer per call and per retry. Returns the byte count,
// null on timeout, throws the same errors as readFrame.
Napi::Value SharedMemory::ReadFrameInto(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (!base_) {
    Napi::Error::New(env, "Not connected").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  napi_value dst = info[0];
  bool isTyped = false;
  if (dst == nullptr || napi_is_typedarray(env, dst, &isTyped) != napi_ok || !isTyped) {
    Napi::TypeError::New(env, "Args: dstTypedArray, [timeout]").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  size_t dstLen = 0; void* dstData = nullptr;
  if (napi_get_typedarray_info(env, dst, nullptr, &dstLen, &dstData, nullptr, nullptr) != napi_ok) {
    return env.Null();
  }
  uint8_t* dstPtr = static_cast<uint8_t*>(dstData); // view start, byte_offset already applied

  DWORD timeout = INFINITE;
  if (info.Length() > 1 && info[1].IsNumber()) {
    timeout = (DWORD)info[1].As<Napi::Number>().Int64Value();
  }

  if (hEvent_) {
    if (WaitForSingleObject(hEvent_, timeout) == WAIT_TIMEOUT) {
      return env.Null();
    }
  }

  SharedHeader* hdr = headerPtr();
  uint32_t startSeq, endSeq;
  size_t frameBytes;
  const int MAX_RETRIES = 10;
  int retries = 0;
  int spinCount = 0;
  const int SPIN_LIMIT = 2000;

  do {
    if (retries++ > MAX_RETRIES) {
       Napi::Error::New(env, "ReadFrame contention").ThrowAsJavaScriptException();
       return env.Undefined();
    }

    startSeq = hdr->seq;
    if (startSeq & 1) {
        if (spinCount < SPIN_LIMIT) { spinCount++; _mm_pause(); continue; }
        else { Sleep(0); spinCount = 0; continue; }
    }

    MemoryBarrier();
    frameBytes = hdr->frame_size;
    if (frameBytes > dataCapacity()) frameBytes = 0;
    if (frameBytes > dstLen) frameBytes = dstLen;

    if (frameBytes > 0) memcpy(dstPtr, dataPtr(), frameBytes);

    MemoryBarrier();
    endSeq = hdr->seq;

    if (startSeq == endSeq) {
       return Napi::Number::New(env, (double)frameBytes);
    }

    spinCount = 0;

  } while (true);
}

Napi::Value SharedMemory::Close(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  RetireMapping();
  if (hEvent_) { CloseHandle(hEvent_); hEvent_ = nullptr; }
  return Napi::Boolean::New(env, true);
}

Napi::Value SharedMemory::GetMetadata(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (!base_) return env.Undefined();

  SharedHeader* hdr = headerPtr();
  Napi::Object ret = Napi::Object::New(env);

  ret.Set("width", hdr->width);
  ret.Set("height", hdr->height);
  ret.Set("channels", hdr->channels);
  ret.Set("frame_index", Napi::Number::New(env, (double)hdr->frame_index)); // JS Number (lossy > 2^53)

  return ret;
}

Napi::Object InitModule(Napi::Env env, Napi::Object exports) {
  return SharedMemory::Init(env, exports);
}

NODE_API_MODULE(NODE_GYP_MODULE_NAME, InitModule)
