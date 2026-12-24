/*! @noble/hashes 2.5.1 (argon2.js) - MIT License - Copyright (c) 2022 Paul Miller (https://paulmillr.com) */
var __defProp = Object.defineProperty;
var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);

// node_modules/@noble/hashes/utils.js
function isBytes(a) {
  return a instanceof Uint8Array || ArrayBuffer.isView(a) && a.constructor.name === "Uint8Array" && "BYTES_PER_ELEMENT" in a && a.BYTES_PER_ELEMENT === 1;
}
var atitle = (title) => title ? `"${title}" ` : "";
var hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
function anumber(n, title = "") {
  if (typeof n !== "number")
    throw new TypeError(atitle(title) + "expected number, got " + typeof n);
  if (!Number.isSafeInteger(n) || n < 0)
    throw new RangeError(atitle(title) + "expected integer >= 0, got " + n);
  return n;
}
function _checkOutputLength(length, title = "outputLen") {
  anumber(length, title);
  if (length >= 2 ** 29)
    throw new RangeError(atitle(title) + "expected fewer than 2^29 bytes");
  return length;
}
function abytes(value, length, title = "") {
  if (isBytes(value) && (length === void 0 || value.length === length))
    return value;
  if (length !== void 0)
    anumber(length, "length");
  const bytes = isBytes(value);
  const ofLen = length !== void 0 ? ` of length ${length}` : "";
  const got = bytes ? `length=${value.length}` : `type=${typeof value}`;
  const message = atitle(title) + "expected Uint8Array" + ofLen + ", got " + got;
  if (!bytes)
    throw new TypeError(message);
  throw new RangeError(message);
}
function copyBytes(bytes) {
  return Uint8Array.from(abytes(bytes));
}
var aobject = (value, label) => {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.prototype.toString.call(value) !== "[object Object]")
    throw new TypeError(atitle(label === "object" ? "" : label) + "expected object, got type=" + typeof value);
};
var aopts = (value, label) => {
  aobject(value, label);
  if (ArrayBuffer.isView(value))
    throw new TypeError(`"${label}" expected object, got ArrayBuffer view`);
  if (hasOwn(value, "__proto__"))
    throw new TypeError(`"${label}.__proto__" is not allowed`);
};
function aexists(instance, checkFinished = true) {
  if (checkFinished !== true && checkFinished !== false)
    throw new TypeError('"checkFinished" expected boolean, got type=' + typeof checkFinished);
  if (instance.destroyed)
    throw new Error("hash was destroyed");
  if (checkFinished && instance.finished)
    throw new Error("digest() was already called");
}
function aoutput(out, instance) {
  abytes(out, void 0, "output");
  const min = instance.outputLen;
  if (!(out.length >= min)) {
    throw new RangeError('"output" expected length >= ' + min);
  }
}
function u8(arr) {
  return new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
}
function u32(arr) {
  return new Uint32Array(arr.buffer, arr.byteOffset, Math.floor(arr.byteLength / 4));
}
function clean(...arrays) {
  for (let i = 0; i < arrays.length; i++) {
    arrays[i].fill(0);
  }
}
var isLE = /* @__PURE__ */ (() => new Uint8Array(new Uint32Array([287454020]).buffer)[0] === 68)();
function byteSwap(word) {
  return word << 24 & 4278190080 | word << 8 & 16711680 | word >>> 8 & 65280 | word >>> 24 & 255;
}
var swap8IfBE = isLE ? (n) => n : (n) => byteSwap(n) >>> 0;
function byteSwap32(arr) {
  for (let i = 0; i < arr.length; i++) {
    arr[i] = byteSwap(arr[i]);
  }
  return arr;
}
var swap32IfBE = isLE ? (u) => u : byteSwap32;
function nextTick(onReject) {
  const host = globalThis;
  if (typeof host.scheduler?.yield === "function") {
    const promise = host.scheduler.yield();
    if (onReject)
      promise.catch(onReject);
    return promise;
  }
  return new Promise((resolve) => host.setTimeout(resolve, 0));
}
function utf8ToBytes(str) {
  if (typeof str !== "string")
    throw new TypeError("string expected");
  const encoded = new TextEncoder().encode(str);
  try {
    return new Uint8Array(encoded);
  } finally {
    clean(encoded);
  }
}
function kdfInputToBytes(data, errorTitle = "") {
  if (typeof data === "string")
    return utf8ToBytes(data);
  return abytes(data, void 0, errorTitle);
}
function checkOpts(defaults, opts, title = "opts", keys = []) {
  aopts(defaults, "defaults");
  if (opts !== void 0)
    aopts(opts, title);
  const merged = Object.assign(/* @__PURE__ */ Object.create(null), defaults, opts);
  if (opts === void 0)
    return merged;
  const proto = Object.getPrototypeOf(opts);
  if ((proto === Object.prototype || proto === null) && Object.getOwnPropertyNames(opts).length === Object.keys(opts).length)
    return merged;
  for (const k of keys.concat(Object.keys(defaults))) {
    if (hasOwn(opts, k)) {
      if (!Object.prototype.propertyIsEnumerable.call(opts, k))
        merged[k] = opts[k];
    } else if (k in opts) {
      for (let p = proto; p !== null; p = Object.getPrototypeOf(p)) {
        if (!hasOwn(p, k))
          continue;
        if (p === Object.prototype)
          break;
        throw new TypeError(`"${k}" option must be an own property`);
      }
    }
  }
  return merged;
}
function _initHasher(hashC, hashCons, info) {
  const tmp = hashCons(void 0);
  hashC.outputLen = tmp.outputLen;
  hashC.blockLen = tmp.blockLen;
  hashC.canXOF = tmp.canXOF;
  hashC.create = (opts) => hashCons(opts);
  if (info)
    Object.assign(hashC, info);
  return Object.freeze(hashC);
}
function _createHasher(hashCons, info) {
  const hashC = (msg, opts) => {
    const h = hashCons(opts);
    try {
      return h.update(msg).digest();
    } catch (error) {
      h.destroy();
      throw error;
    }
  };
  return _initHasher(hashC, hashCons, info);
}

// node_modules/@noble/hashes/_blake.js
var BSIGMA = /* @__PURE__ */ (() => {
  const hex = "0123456789abcdefea489fd61c02b753b8c052fdae3671947931dcbe265a40f8905724afe1bc683d2c6a0b834d75fe19c51fed4a0763928bdb7ec13950f4862a6fe9b308c2d714a5a2847615fb9e3cd0";
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++)
    t[i] = parseInt(hex[i % 160], 16);
  return t;
})();

// node_modules/@noble/hashes/blake2.js
var B2_KEYS = ["dkLen", "key", "salt", "personalization"];
var B2B_IV = /* @__PURE__ */ Int32Array.from([
  4089235720,
  1779033703,
  2227873595,
  3144134277,
  4271175723,
  1013904242,
  1595750129,
  2773480762,
  2917565137,
  1359893119,
  725511199,
  2600822924,
  4215389547,
  528734635,
  327033209,
  1541459225
]);
var BSIGMA2 = /* @__PURE__ */ (() => {
  const t = new Uint8Array(192);
  for (let i = 0; i < 192; i++)
    t[i] = BSIGMA[i] << 1;
  return t;
})();
var swapWordsIfBE = swap32IfBE;
function checkBlake2Opts(outputLen, opts = {}, keyLen, saltLen, persLen) {
  anumber(keyLen);
  if (outputLen <= 0 || outputLen > keyLen)
    throw new Error('"dkLen" must be 1..' + keyLen + ", got " + outputLen);
  const { key, salt, personalization } = opts;
  if (key !== void 0) {
    abytes(key, void 0, "key");
    if (key.length < 1 || key.length > keyLen)
      throw new Error('"key" expected to be undefined or of length=1..' + keyLen);
  }
  if (salt !== void 0)
    abytes(salt, saltLen, "salt");
  if (personalization !== void 0)
    abytes(personalization, persLen, "personalization");
}
var _BLAKE2 = class {
  constructor(blockLen, outputLen, words) {
    __publicField(this, "S");
    __publicField(this, "buffer");
    __publicField(this, "buffer32");
    __publicField(this, "words");
    __publicField(this, "finished", false);
    __publicField(this, "destroyed", false);
    __publicField(this, "length", 0);
    __publicField(this, "pos", 0);
    __publicField(this, "blockLen");
    __publicField(this, "outputLen");
    __publicField(this, "canXOF", false);
    anumber(blockLen);
    anumber(outputLen);
    this.blockLen = blockLen;
    this.outputLen = outputLen;
    this.buffer = new Uint8Array(blockLen);
    this.words = words || Uint32Array;
    this.buffer32 = new this.words(this.buffer.buffer, 0, blockLen >>> 2);
  }
  update(data) {
    aexists(this);
    abytes(data);
    const { blockLen, buffer, buffer32 } = this;
    const len = data.length;
    const offset = data.byteOffset;
    const buf = data.buffer;
    for (let pos = 0; pos < len; ) {
      if (this.pos === blockLen) {
        swapWordsIfBE(buffer32);
        this.compress(buffer32, 0, false);
        swapWordsIfBE(buffer32);
        this.pos = 0;
      }
      const take = Math.min(blockLen - this.pos, len - pos);
      const dataOffset = offset + pos;
      if (isLE && take === blockLen && !(dataOffset % 4) && pos + take < len) {
        const data32 = new this.words(buf, dataOffset, Math.floor((len - pos) / 4));
        for (let pos32 = 0; pos + blockLen < len; pos32 += buffer32.length, pos += blockLen) {
          this.length += blockLen;
          this.compress(data32, pos32, false);
        }
        continue;
      }
      buffer.set(pos === 0 && take === len ? data : data.subarray(pos, pos + take), this.pos);
      this.pos += take;
      this.length += take;
      pos += take;
    }
    return this;
  }
  digestInto(out) {
    aexists(this);
    aoutput(out, this);
    if (out.byteOffset & 3)
      throw new RangeError('"output" expected 4-byte aligned byteOffset, got ' + out.byteOffset);
    const { pos, buffer32 } = this;
    this.finished = true;
    this.buffer.fill(0, pos);
    swapWordsIfBE(buffer32);
    this.compress(buffer32, 0, true);
    swapWordsIfBE(buffer32);
    const state = this.get();
    const out32 = out === this.buffer ? buffer32 : u32(out);
    const full = Math.floor(this.outputLen / 4);
    for (let i = 0; i < full; i++)
      out32[i] = swap8IfBE(state[i]);
    const tail = this.outputLen % 4;
    if (!tail)
      return;
    const off = full * 4;
    const word = state[full];
    for (let i = 0; i < tail; i++)
      out[off + i] = word >>> 8 * i;
  }
  digest() {
    const { buffer, outputLen } = this;
    this.digestInto(buffer);
    const res = buffer.slice(0, outputLen);
    this.destroy();
    return res;
  }
  _cloneInto(to) {
    const { buffer, length, finished, destroyed, outputLen, pos } = this;
    to || (to = new this.constructor({ dkLen: outputLen }));
    if (this.S)
      to.S.set(this.S);
    to.buffer.set(buffer);
    to.destroyed = destroyed;
    to.finished = finished;
    to.length = length;
    to.pos = pos;
    to.outputLen = outputLen;
    return to;
  }
  clone() {
    return this._cloneInto();
  }
};
var _BLAKE2b = class extends _BLAKE2 {
  constructor(opts = {}) {
    opts = checkOpts({}, opts, "opts", B2_KEYS);
    const olen = opts.dkLen === void 0 ? 64 : opts.dkLen;
    super(128, olen, Int32Array);
    // Same IV words as SHA-512 / BLAKE2b, encoded as LE u32 low/high halves.
    __publicField(this, "S", B2B_IV.slice());
    checkBlake2Opts(olen, opts, 64, 16, 16);
    let { key, personalization, salt } = opts;
    let keyLength = 0;
    if (key !== void 0) {
      abytes(key, void 0, "key");
      keyLength = key.length;
    }
    const H = this.S;
    H[0] ^= this.outputLen | keyLength << 8 | 1 << 16 | 1 << 24;
    if (salt !== void 0) {
      const slt = u32(copyBytes(salt));
      for (let i = 0; i < 4; i++)
        H[8 + i] ^= swap8IfBE(slt[i]);
    }
    if (personalization !== void 0) {
      const pers = u32(copyBytes(personalization));
      for (let i = 0; i < 4; i++)
        H[12 + i] ^= swap8IfBE(pers[i]);
    }
    if (key !== void 0) {
      const tmp = new Uint8Array(this.blockLen);
      tmp.set(key);
      this.update(tmp);
      clean(tmp);
    }
  }
  get() {
    return this.S;
  }
  // BEGIN generated BLAKE2b compression
  // Generated by test/misc/unrolled-blake2.js from RFC 7693 SIGMA. Do not edit by hand.
  // Work vector in 32 scalar locals, one round body looped twelve times with pure int32
  // unsigned-compare carries and pre-doubled BSIGMA2 (avoids float64 carries and divisions).
  // prettier-ignore
  compress(msg, offset, isLast) {
    const length = this.length, H = this.S;
    let v0l = H[0], v0h = H[1];
    let v1l = H[2], v1h = H[3];
    let v2l = H[4], v2h = H[5];
    let v3l = H[6], v3h = H[7];
    let v4l = H[8], v4h = H[9];
    let v5l = H[10], v5h = H[11];
    let v6l = H[12], v6h = H[13];
    let v7l = H[14], v7h = H[15];
    let v8l = B2B_IV[0], v8h = B2B_IV[1];
    let v9l = B2B_IV[2], v9h = B2B_IV[3];
    let v10l = B2B_IV[4], v10h = B2B_IV[5];
    let v11l = B2B_IV[6], v11h = B2B_IV[7];
    let v12l = B2B_IV[8] ^ (length | 0), v12h = B2B_IV[9] ^ (length / 4294967296 | 0);
    let v13l = B2B_IV[10], v13h = B2B_IV[11];
    let v14l = isLast ? ~B2B_IV[12] : B2B_IV[12], v14h = isLast ? ~B2B_IV[13] : B2B_IV[13];
    let v15l = B2B_IV[14], v15h = B2B_IV[15];
    let xh = 0, xl = 0, m = 0;
    const S = BSIGMA2;
    for (let j = 0; j < 192; j += 16) {
      m = S[j];
      xl = v0l + v4l | 0;
      xh = +(xl >>> 0 < v0l >>> 0);
      v0l = xl + msg[offset + m] | 0;
      xh = xh + +(v0l >>> 0 < xl >>> 0) | 0;
      v0h = ((v0h + v4h | 0) + msg[offset + m + 1] | 0) + xh | 0;
      xh = v12h ^ v0h;
      xl = v12l ^ v0l;
      v12h = xl;
      v12l = xh;
      xl = v8l + v12l | 0;
      v8h = (v8h + v12h | 0) + +(xl >>> 0 < v8l >>> 0) | 0;
      v8l = xl;
      xh = v4h ^ v8h;
      xl = v4l ^ v8l;
      v4h = xh >>> 24 | xl << 8;
      v4l = xh << 8 | xl >>> 24;
      m = S[j + 1];
      xl = v0l + v4l | 0;
      xh = +(xl >>> 0 < v0l >>> 0);
      v0l = xl + msg[offset + m] | 0;
      xh = xh + +(v0l >>> 0 < xl >>> 0) | 0;
      v0h = ((v0h + v4h | 0) + msg[offset + m + 1] | 0) + xh | 0;
      xh = v12h ^ v0h;
      xl = v12l ^ v0l;
      v12h = xh >>> 16 | xl << 16;
      v12l = xh << 16 | xl >>> 16;
      xl = v8l + v12l | 0;
      v8h = (v8h + v12h | 0) + +(xl >>> 0 < v8l >>> 0) | 0;
      v8l = xl;
      xh = v4h ^ v8h;
      xl = v4l ^ v8l;
      v4h = xh << 1 | xl >>> 31;
      v4l = xh >>> 31 | xl << 1;
      m = S[j + 2];
      xl = v1l + v5l | 0;
      xh = +(xl >>> 0 < v1l >>> 0);
      v1l = xl + msg[offset + m] | 0;
      xh = xh + +(v1l >>> 0 < xl >>> 0) | 0;
      v1h = ((v1h + v5h | 0) + msg[offset + m + 1] | 0) + xh | 0;
      xh = v13h ^ v1h;
      xl = v13l ^ v1l;
      v13h = xl;
      v13l = xh;
      xl = v9l + v13l | 0;
      v9h = (v9h + v13h | 0) + +(xl >>> 0 < v9l >>> 0) | 0;
      v9l = xl;
      xh = v5h ^ v9h;
      xl = v5l ^ v9l;
      v5h = xh >>> 24 | xl << 8;
      v5l = xh << 8 | xl >>> 24;
      m = S[j + 3];
      xl = v1l + v5l | 0;
      xh = +(xl >>> 0 < v1l >>> 0);
      v1l = xl + msg[offset + m] | 0;
      xh = xh + +(v1l >>> 0 < xl >>> 0) | 0;
      v1h = ((v1h + v5h | 0) + msg[offset + m + 1] | 0) + xh | 0;
      xh = v13h ^ v1h;
      xl = v13l ^ v1l;
      v13h = xh >>> 16 | xl << 16;
      v13l = xh << 16 | xl >>> 16;
      xl = v9l + v13l | 0;
      v9h = (v9h + v13h | 0) + +(xl >>> 0 < v9l >>> 0) | 0;
      v9l = xl;
      xh = v5h ^ v9h;
      xl = v5l ^ v9l;
      v5h = xh << 1 | xl >>> 31;
      v5l = xh >>> 31 | xl << 1;
      m = S[j + 4];
      xl = v2l + v6l | 0;
      xh = +(xl >>> 0 < v2l >>> 0);
      v2l = xl + msg[offset + m] | 0;
      xh = xh + +(v2l >>> 0 < xl >>> 0) | 0;
      v2h = ((v2h + v6h | 0) + msg[offset + m + 1] | 0) + xh | 0;
      xh = v14h ^ v2h;
      xl = v14l ^ v2l;
      v14h = xl;
      v14l = xh;
      xl = v10l + v14l | 0;
      v10h = (v10h + v14h | 0) + +(xl >>> 0 < v10l >>> 0) | 0;
      v10l = xl;
      xh = v6h ^ v10h;
      xl = v6l ^ v10l;
      v6h = xh >>> 24 | xl << 8;
      v6l = xh << 8 | xl >>> 24;
      m = S[j + 5];
      xl = v2l + v6l | 0;
      xh = +(xl >>> 0 < v2l >>> 0);
      v2l = xl + msg[offset + m] | 0;
      xh = xh + +(v2l >>> 0 < xl >>> 0) | 0;
      v2h = ((v2h + v6h | 0) + msg[offset + m + 1] | 0) + xh | 0;
      xh = v14h ^ v2h;
      xl = v14l ^ v2l;
      v14h = xh >>> 16 | xl << 16;
      v14l = xh << 16 | xl >>> 16;
      xl = v10l + v14l | 0;
      v10h = (v10h + v14h | 0) + +(xl >>> 0 < v10l >>> 0) | 0;
      v10l = xl;
      xh = v6h ^ v10h;
      xl = v6l ^ v10l;
      v6h = xh << 1 | xl >>> 31;
      v6l = xh >>> 31 | xl << 1;
      m = S[j + 6];
      xl = v3l + v7l | 0;
      xh = +(xl >>> 0 < v3l >>> 0);
      v3l = xl + msg[offset + m] | 0;
      xh = xh + +(v3l >>> 0 < xl >>> 0) | 0;
      v3h = ((v3h + v7h | 0) + msg[offset + m + 1] | 0) + xh | 0;
      xh = v15h ^ v3h;
      xl = v15l ^ v3l;
      v15h = xl;
      v15l = xh;
      xl = v11l + v15l | 0;
      v11h = (v11h + v15h | 0) + +(xl >>> 0 < v11l >>> 0) | 0;
      v11l = xl;
      xh = v7h ^ v11h;
      xl = v7l ^ v11l;
      v7h = xh >>> 24 | xl << 8;
      v7l = xh << 8 | xl >>> 24;
      m = S[j + 7];
      xl = v3l + v7l | 0;
      xh = +(xl >>> 0 < v3l >>> 0);
      v3l = xl + msg[offset + m] | 0;
      xh = xh + +(v3l >>> 0 < xl >>> 0) | 0;
      v3h = ((v3h + v7h | 0) + msg[offset + m + 1] | 0) + xh | 0;
      xh = v15h ^ v3h;
      xl = v15l ^ v3l;
      v15h = xh >>> 16 | xl << 16;
      v15l = xh << 16 | xl >>> 16;
      xl = v11l + v15l | 0;
      v11h = (v11h + v15h | 0) + +(xl >>> 0 < v11l >>> 0) | 0;
      v11l = xl;
      xh = v7h ^ v11h;
      xl = v7l ^ v11l;
      v7h = xh << 1 | xl >>> 31;
      v7l = xh >>> 31 | xl << 1;
      m = S[j + 8];
      xl = v0l + v5l | 0;
      xh = +(xl >>> 0 < v0l >>> 0);
      v0l = xl + msg[offset + m] | 0;
      xh = xh + +(v0l >>> 0 < xl >>> 0) | 0;
      v0h = ((v0h + v5h | 0) + msg[offset + m + 1] | 0) + xh | 0;
      xh = v15h ^ v0h;
      xl = v15l ^ v0l;
      v15h = xl;
      v15l = xh;
      xl = v10l + v15l | 0;
      v10h = (v10h + v15h | 0) + +(xl >>> 0 < v10l >>> 0) | 0;
      v10l = xl;
      xh = v5h ^ v10h;
      xl = v5l ^ v10l;
      v5h = xh >>> 24 | xl << 8;
      v5l = xh << 8 | xl >>> 24;
      m = S[j + 9];
      xl = v0l + v5l | 0;
      xh = +(xl >>> 0 < v0l >>> 0);
      v0l = xl + msg[offset + m] | 0;
      xh = xh + +(v0l >>> 0 < xl >>> 0) | 0;
      v0h = ((v0h + v5h | 0) + msg[offset + m + 1] | 0) + xh | 0;
      xh = v15h ^ v0h;
      xl = v15l ^ v0l;
      v15h = xh >>> 16 | xl << 16;
      v15l = xh << 16 | xl >>> 16;
      xl = v10l + v15l | 0;
      v10h = (v10h + v15h | 0) + +(xl >>> 0 < v10l >>> 0) | 0;
      v10l = xl;
      xh = v5h ^ v10h;
      xl = v5l ^ v10l;
      v5h = xh << 1 | xl >>> 31;
      v5l = xh >>> 31 | xl << 1;
      m = S[j + 10];
      xl = v1l + v6l | 0;
      xh = +(xl >>> 0 < v1l >>> 0);
      v1l = xl + msg[offset + m] | 0;
      xh = xh + +(v1l >>> 0 < xl >>> 0) | 0;
      v1h = ((v1h + v6h | 0) + msg[offset + m + 1] | 0) + xh | 0;
      xh = v12h ^ v1h;
      xl = v12l ^ v1l;
      v12h = xl;
      v12l = xh;
      xl = v11l + v12l | 0;
      v11h = (v11h + v12h | 0) + +(xl >>> 0 < v11l >>> 0) | 0;
      v11l = xl;
      xh = v6h ^ v11h;
      xl = v6l ^ v11l;
      v6h = xh >>> 24 | xl << 8;
      v6l = xh << 8 | xl >>> 24;
      m = S[j + 11];
      xl = v1l + v6l | 0;
      xh = +(xl >>> 0 < v1l >>> 0);
      v1l = xl + msg[offset + m] | 0;
      xh = xh + +(v1l >>> 0 < xl >>> 0) | 0;
      v1h = ((v1h + v6h | 0) + msg[offset + m + 1] | 0) + xh | 0;
      xh = v12h ^ v1h;
      xl = v12l ^ v1l;
      v12h = xh >>> 16 | xl << 16;
      v12l = xh << 16 | xl >>> 16;
      xl = v11l + v12l | 0;
      v11h = (v11h + v12h | 0) + +(xl >>> 0 < v11l >>> 0) | 0;
      v11l = xl;
      xh = v6h ^ v11h;
      xl = v6l ^ v11l;
      v6h = xh << 1 | xl >>> 31;
      v6l = xh >>> 31 | xl << 1;
      m = S[j + 12];
      xl = v2l + v7l | 0;
      xh = +(xl >>> 0 < v2l >>> 0);
      v2l = xl + msg[offset + m] | 0;
      xh = xh + +(v2l >>> 0 < xl >>> 0) | 0;
      v2h = ((v2h + v7h | 0) + msg[offset + m + 1] | 0) + xh | 0;
      xh = v13h ^ v2h;
      xl = v13l ^ v2l;
      v13h = xl;
      v13l = xh;
      xl = v8l + v13l | 0;
      v8h = (v8h + v13h | 0) + +(xl >>> 0 < v8l >>> 0) | 0;
      v8l = xl;
      xh = v7h ^ v8h;
      xl = v7l ^ v8l;
      v7h = xh >>> 24 | xl << 8;
      v7l = xh << 8 | xl >>> 24;
      m = S[j + 13];
      xl = v2l + v7l | 0;
      xh = +(xl >>> 0 < v2l >>> 0);
      v2l = xl + msg[offset + m] | 0;
      xh = xh + +(v2l >>> 0 < xl >>> 0) | 0;
      v2h = ((v2h + v7h | 0) + msg[offset + m + 1] | 0) + xh | 0;
      xh = v13h ^ v2h;
      xl = v13l ^ v2l;
      v13h = xh >>> 16 | xl << 16;
      v13l = xh << 16 | xl >>> 16;
      xl = v8l + v13l | 0;
      v8h = (v8h + v13h | 0) + +(xl >>> 0 < v8l >>> 0) | 0;
      v8l = xl;
      xh = v7h ^ v8h;
      xl = v7l ^ v8l;
      v7h = xh << 1 | xl >>> 31;
      v7l = xh >>> 31 | xl << 1;
      m = S[j + 14];
      xl = v3l + v4l | 0;
      xh = +(xl >>> 0 < v3l >>> 0);
      v3l = xl + msg[offset + m] | 0;
      xh = xh + +(v3l >>> 0 < xl >>> 0) | 0;
      v3h = ((v3h + v4h | 0) + msg[offset + m + 1] | 0) + xh | 0;
      xh = v14h ^ v3h;
      xl = v14l ^ v3l;
      v14h = xl;
      v14l = xh;
      xl = v9l + v14l | 0;
      v9h = (v9h + v14h | 0) + +(xl >>> 0 < v9l >>> 0) | 0;
      v9l = xl;
      xh = v4h ^ v9h;
      xl = v4l ^ v9l;
      v4h = xh >>> 24 | xl << 8;
      v4l = xh << 8 | xl >>> 24;
      m = S[j + 15];
      xl = v3l + v4l | 0;
      xh = +(xl >>> 0 < v3l >>> 0);
      v3l = xl + msg[offset + m] | 0;
      xh = xh + +(v3l >>> 0 < xl >>> 0) | 0;
      v3h = ((v3h + v4h | 0) + msg[offset + m + 1] | 0) + xh | 0;
      xh = v14h ^ v3h;
      xl = v14l ^ v3l;
      v14h = xh >>> 16 | xl << 16;
      v14l = xh << 16 | xl >>> 16;
      xl = v9l + v14l | 0;
      v9h = (v9h + v14h | 0) + +(xl >>> 0 < v9l >>> 0) | 0;
      v9l = xl;
      xh = v4h ^ v9h;
      xl = v4l ^ v9l;
      v4h = xh << 1 | xl >>> 31;
      v4l = xh >>> 31 | xl << 1;
    }
    H[0] ^= v0l ^ v8l;
    H[1] ^= v0h ^ v8h;
    H[2] ^= v1l ^ v9l;
    H[3] ^= v1h ^ v9h;
    H[4] ^= v2l ^ v10l;
    H[5] ^= v2h ^ v10h;
    H[6] ^= v3l ^ v11l;
    H[7] ^= v3h ^ v11h;
    H[8] ^= v4l ^ v12l;
    H[9] ^= v4h ^ v12h;
    H[10] ^= v5l ^ v13l;
    H[11] ^= v5h ^ v13h;
    H[12] ^= v6l ^ v14l;
    H[13] ^= v6h ^ v14h;
    H[14] ^= v7l ^ v15l;
    H[15] ^= v7h ^ v15h;
  }
  // END generated BLAKE2b compression
  destroy() {
    this.destroyed = true;
    clean(this.buffer32, this.S);
  }
};
var blake2b = /* @__PURE__ */ _createHasher((opts) => new _BLAKE2b(opts));

// node_modules/@noble/hashes/argon2.js
var AT = { Argon2d: 0, Argon2i: 1, Argon2id: 2 };
var ARGON2_SYNC_POINTS = 4;
var abytesOrZero = (buf, errorTitle = "") => {
  if (buf === void 0)
    return Uint8Array.of();
  return kdfInputToBytes(buf, errorTitle);
};
var A2_BUF = /* @__PURE__ */ new Int32Array(768);
var fHi = (a, b, rl) => ((a >>> 0) + 0.5) * 4656612873077393e-25 * ((b >>> 0) + 0.5) - (rl ^ -2147483648) * 23283064365386963e-26 | 0;
function P(s, d) {
  s &= 511;
  d &= 1023;
  let rl = 0, xl = 0, xh = 0;
  let V00l = A2_BUF[s], V00h = A2_BUF[s + 1];
  let V01l = A2_BUF[s + 2], V01h = A2_BUF[s + 3];
  let V02l = A2_BUF[s + 4], V02h = A2_BUF[s + 5];
  let V03l = A2_BUF[s + 6], V03h = A2_BUF[s + 7];
  let V04l = A2_BUF[s + 8], V04h = A2_BUF[s + 9];
  let V05l = A2_BUF[s + 10], V05h = A2_BUF[s + 11];
  let V06l = A2_BUF[s + 12], V06h = A2_BUF[s + 13];
  let V07l = A2_BUF[s + 14], V07h = A2_BUF[s + 15];
  let V08l = A2_BUF[s + 16], V08h = A2_BUF[s + 17];
  let V09l = A2_BUF[s + 18], V09h = A2_BUF[s + 19];
  let V10l = A2_BUF[s + 20], V10h = A2_BUF[s + 21];
  let V11l = A2_BUF[s + 22], V11h = A2_BUF[s + 23];
  let V12l = A2_BUF[s + 24], V12h = A2_BUF[s + 25];
  let V13l = A2_BUF[s + 26], V13h = A2_BUF[s + 27];
  let V14l = A2_BUF[s + 28], V14h = A2_BUF[s + 29];
  let V15l = A2_BUF[s + 30], V15h = A2_BUF[s + 31];
  for (let r = 0; ; r++) {
    rl = (V00l + V04l | 0) + (Math.imul(V00l, V04l) << 1) | 0;
    V00h = (V00h + V04h | 0) + fHi(V00l, V04l, rl) | 0;
    V00l = rl;
    xh = V12h ^ V00h;
    V12h = V12l ^ V00l;
    V12l = xh;
    rl = (V01l + V05l | 0) + (Math.imul(V01l, V05l) << 1) | 0;
    V01h = (V01h + V05h | 0) + fHi(V01l, V05l, rl) | 0;
    V01l = rl;
    xh = V13h ^ V01h;
    V13h = V13l ^ V01l;
    V13l = xh;
    rl = (V02l + V06l | 0) + (Math.imul(V02l, V06l) << 1) | 0;
    V02h = (V02h + V06h | 0) + fHi(V02l, V06l, rl) | 0;
    V02l = rl;
    xh = V14h ^ V02h;
    V14h = V14l ^ V02l;
    V14l = xh;
    rl = (V03l + V07l | 0) + (Math.imul(V03l, V07l) << 1) | 0;
    V03h = (V03h + V07h | 0) + fHi(V03l, V07l, rl) | 0;
    V03l = rl;
    xh = V15h ^ V03h;
    V15h = V15l ^ V03l;
    V15l = xh;
    rl = (V08l + V12l | 0) + (Math.imul(V08l, V12l) << 1) | 0;
    V08h = (V08h + V12h | 0) + fHi(V08l, V12l, rl) | 0;
    V08l = rl;
    xh = V04h ^ V08h;
    xl = V04l ^ V08l;
    V04h = xh >>> 24 | xl << 8;
    V04l = xh << 8 | xl >>> 24;
    rl = (V09l + V13l | 0) + (Math.imul(V09l, V13l) << 1) | 0;
    V09h = (V09h + V13h | 0) + fHi(V09l, V13l, rl) | 0;
    V09l = rl;
    xh = V05h ^ V09h;
    xl = V05l ^ V09l;
    V05h = xh >>> 24 | xl << 8;
    V05l = xh << 8 | xl >>> 24;
    rl = (V10l + V14l | 0) + (Math.imul(V10l, V14l) << 1) | 0;
    V10h = (V10h + V14h | 0) + fHi(V10l, V14l, rl) | 0;
    V10l = rl;
    xh = V06h ^ V10h;
    xl = V06l ^ V10l;
    V06h = xh >>> 24 | xl << 8;
    V06l = xh << 8 | xl >>> 24;
    rl = (V11l + V15l | 0) + (Math.imul(V11l, V15l) << 1) | 0;
    V11h = (V11h + V15h | 0) + fHi(V11l, V15l, rl) | 0;
    V11l = rl;
    xh = V07h ^ V11h;
    xl = V07l ^ V11l;
    V07h = xh >>> 24 | xl << 8;
    V07l = xh << 8 | xl >>> 24;
    rl = (V00l + V04l | 0) + (Math.imul(V00l, V04l) << 1) | 0;
    V00h = (V00h + V04h | 0) + fHi(V00l, V04l, rl) | 0;
    V00l = rl;
    xh = V12h ^ V00h;
    xl = V12l ^ V00l;
    V12h = xh >>> 16 | xl << 16;
    V12l = xh << 16 | xl >>> 16;
    rl = (V01l + V05l | 0) + (Math.imul(V01l, V05l) << 1) | 0;
    V01h = (V01h + V05h | 0) + fHi(V01l, V05l, rl) | 0;
    V01l = rl;
    xh = V13h ^ V01h;
    xl = V13l ^ V01l;
    V13h = xh >>> 16 | xl << 16;
    V13l = xh << 16 | xl >>> 16;
    rl = (V02l + V06l | 0) + (Math.imul(V02l, V06l) << 1) | 0;
    V02h = (V02h + V06h | 0) + fHi(V02l, V06l, rl) | 0;
    V02l = rl;
    xh = V14h ^ V02h;
    xl = V14l ^ V02l;
    V14h = xh >>> 16 | xl << 16;
    V14l = xh << 16 | xl >>> 16;
    rl = (V03l + V07l | 0) + (Math.imul(V03l, V07l) << 1) | 0;
    V03h = (V03h + V07h | 0) + fHi(V03l, V07l, rl) | 0;
    V03l = rl;
    xh = V15h ^ V03h;
    xl = V15l ^ V03l;
    V15h = xh >>> 16 | xl << 16;
    V15l = xh << 16 | xl >>> 16;
    rl = (V08l + V12l | 0) + (Math.imul(V08l, V12l) << 1) | 0;
    V08h = (V08h + V12h | 0) + fHi(V08l, V12l, rl) | 0;
    V08l = rl;
    xh = V04h ^ V08h;
    xl = V04l ^ V08l;
    V04h = xh << 1 | xl >>> 31;
    V04l = xh >>> 31 | xl << 1;
    rl = (V09l + V13l | 0) + (Math.imul(V09l, V13l) << 1) | 0;
    V09h = (V09h + V13h | 0) + fHi(V09l, V13l, rl) | 0;
    V09l = rl;
    xh = V05h ^ V09h;
    xl = V05l ^ V09l;
    V05h = xh << 1 | xl >>> 31;
    V05l = xh >>> 31 | xl << 1;
    rl = (V10l + V14l | 0) + (Math.imul(V10l, V14l) << 1) | 0;
    V10h = (V10h + V14h | 0) + fHi(V10l, V14l, rl) | 0;
    V10l = rl;
    xh = V06h ^ V10h;
    xl = V06l ^ V10l;
    V06h = xh << 1 | xl >>> 31;
    V06l = xh >>> 31 | xl << 1;
    rl = (V11l + V15l | 0) + (Math.imul(V11l, V15l) << 1) | 0;
    V11h = (V11h + V15h | 0) + fHi(V11l, V15l, rl) | 0;
    V11l = rl;
    xh = V07h ^ V11h;
    xl = V07l ^ V11l;
    V07h = xh << 1 | xl >>> 31;
    V07l = xh >>> 31 | xl << 1;
    if (r)
      break;
    xl = V04l;
    V04l = V05l;
    V05l = V06l;
    V06l = V07l;
    V07l = xl;
    xh = V04h;
    V04h = V05h;
    V05h = V06h;
    V06h = V07h;
    V07h = xh;
    xl = V08l;
    V08l = V10l;
    V10l = xl;
    xl = V09l;
    V09l = V11l;
    V11l = xl;
    xh = V08h;
    V08h = V10h;
    V10h = xh;
    xh = V09h;
    V09h = V11h;
    V11h = xh;
    xl = V15l;
    V15l = V14l;
    V14l = V13l;
    V13l = V12l;
    V12l = xl;
    xh = V15h;
    V15h = V14h;
    V14h = V13h;
    V13h = V12h;
    V12h = xh;
  }
  A2_BUF[d] = V00l;
  A2_BUF[d + 1] = V00h;
  A2_BUF[d + 2] = V01l;
  A2_BUF[d + 3] = V01h;
  A2_BUF[d + 32] = V02l;
  A2_BUF[d + 33] = V02h;
  A2_BUF[d + 34] = V03l;
  A2_BUF[d + 35] = V03h;
  A2_BUF[d + 64] = V07l;
  A2_BUF[d + 65] = V07h;
  A2_BUF[d + 66] = V04l;
  A2_BUF[d + 67] = V04h;
  A2_BUF[d + 96] = V05l;
  A2_BUF[d + 97] = V05h;
  A2_BUF[d + 98] = V06l;
  A2_BUF[d + 99] = V06h;
  A2_BUF[d + 128] = V10l;
  A2_BUF[d + 129] = V10h;
  A2_BUF[d + 130] = V11l;
  A2_BUF[d + 131] = V11h;
  A2_BUF[d + 160] = V08l;
  A2_BUF[d + 161] = V08h;
  A2_BUF[d + 162] = V09l;
  A2_BUF[d + 163] = V09h;
  A2_BUF[d + 192] = V13l;
  A2_BUF[d + 193] = V13h;
  A2_BUF[d + 194] = V14l;
  A2_BUF[d + 195] = V14h;
  A2_BUF[d + 224] = V15l;
  A2_BUF[d + 225] = V15h;
  A2_BUF[d + 226] = V12l;
  A2_BUF[d + 227] = V12h;
}
function block(x, xPos, yPos, outPos, xorOut) {
  xPos &= 1073741823;
  yPos &= 1073741823;
  outPos &= 1073741823;
  for (let i = 0; i < 256; i += 4) {
    A2_BUF[i] = x[xPos + i] ^ x[yPos + i];
    A2_BUF[i + 1] = x[xPos + i + 1] ^ x[yPos + i + 1];
    A2_BUF[i + 2] = x[xPos + i + 2] ^ x[yPos + i + 2];
    A2_BUF[i + 3] = x[xPos + i + 3] ^ x[yPos + i + 3];
  }
  P(0, 256);
  P(32, 260);
  P(64, 264);
  P(96, 268);
  P(128, 272);
  P(160, 276);
  P(192, 280);
  P(224, 284);
  P(256, 512);
  P(288, 516);
  P(320, 520);
  P(352, 524);
  P(384, 528);
  P(416, 532);
  P(448, 536);
  P(480, 540);
  if (xorOut) {
    for (let i = 0; i < 256; i += 4) {
      x[outPos + i] ^= A2_BUF[i] ^ A2_BUF[512 + i];
      x[outPos + i + 1] ^= A2_BUF[i + 1] ^ A2_BUF[513 + i];
      x[outPos + i + 2] ^= A2_BUF[i + 2] ^ A2_BUF[514 + i];
      x[outPos + i + 3] ^= A2_BUF[i + 3] ^ A2_BUF[515 + i];
    }
  } else {
    for (let i = 0; i < 256; i += 4) {
      x[outPos + i] = A2_BUF[i] ^ A2_BUF[512 + i];
      x[outPos + i + 1] = A2_BUF[i + 1] ^ A2_BUF[513 + i];
      x[outPos + i + 2] = A2_BUF[i + 2] ^ A2_BUF[514 + i];
      x[outPos + i + 3] = A2_BUF[i + 3] ^ A2_BUF[515 + i];
    }
  }
}
function Hp(A, dkLen) {
  const A8 = u8(A);
  const T = new Uint32Array(1);
  const T8 = u8(T);
  T[0] = swap8IfBE(dkLen);
  const first = blake2b.create({ dkLen: Math.min(dkLen, 64) });
  let V;
  try {
    V = first.update(T8).update(A8).digest();
  } catch (error) {
    first.destroy();
    throw error;
  }
  if (dkLen <= 64)
    return V;
  let out;
  try {
    out = new Uint8Array(dkLen);
    out.set(V.subarray(0, 32));
    let pos = 32;
    const init = blake2b.create();
    const Vh = blake2b.create();
    try {
      for (; dkLen - pos > 64; pos += 32) {
        init._cloneInto(Vh).update(V).digestInto(V);
        out.set(V.subarray(0, 32), pos);
      }
    } finally {
      Vh.destroy();
      init.destroy();
    }
    const last = blake2b.create({ dkLen: dkLen - pos });
    try {
      last.update(V).digestInto(out.subarray(pos));
    } finally {
      last.destroy();
    }
    return out;
  } catch (error) {
    if (out)
      clean(out);
    throw error;
  } finally {
    clean(V, T);
  }
}
function indexAlpha(r, s, laneLen, segmentLen, index, randL, sameLane = false) {
  let area;
  if (r === 0) {
    if (s === 0)
      area = index - 1;
    else if (sameLane)
      area = s * segmentLen + index - 1;
    else
      area = s * segmentLen + (index == 0 ? -1 : 0);
  } else if (sameLane)
    area = laneLen - segmentLen + index - 1;
  else
    area = laneLen - segmentLen + (index == 0 ? -1 : 0);
  const startPos = r !== 0 && s !== ARGON2_SYNC_POINTS - 1 ? (s + 1) * segmentLen : 0;
  const randLow = Math.imul(randL, randL);
  const randHigh = (randL * randL - (randLow >>> 0)) * 23283064365386963e-26 + 0.5 >>> 0;
  const areaLow = Math.imul(area, randHigh);
  const areaHigh = (area * randHigh - (areaLow >>> 0)) * 23283064365386963e-26 + 0.5 | 0;
  const pos = startPos + (area - 1 - areaHigh);
  return pos >= laneLen ? pos - laneLen : pos;
}
var maxUint32 = 4294967296;
var ARGON2_DEFAULT_MEMORY = 1048576;
var ARGON2_DEFAULT_MAXMEM = 1073741824;
function isU32(num) {
  return Number.isSafeInteger(num) && num >= 0 && num < maxUint32;
}
var ARGON2_KEYS = [
  "t",
  "m",
  "p",
  "version",
  "key",
  "personalization",
  "dkLen",
  "asyncTick",
  "maxmem",
  "onProgress"
];
function argon2Opts(opts = {}) {
  opts = checkOpts({}, opts, "opts", ARGON2_KEYS);
  const merged = Object.assign(/* @__PURE__ */ Object.create(null), {
    t: 3,
    m: ARGON2_DEFAULT_MEMORY,
    p: 1,
    version: 19,
    dkLen: 32,
    maxmem: ARGON2_DEFAULT_MAXMEM,
    asyncTick: 10
  });
  for (let [k, v] of Object.entries(opts))
    if (v !== void 0)
      merged[k] = v;
  const { dkLen, p, m, t, version, onProgress, asyncTick } = merged;
  anumber(dkLen, "dkLen");
  anumber(p, "p");
  anumber(m, "m");
  anumber(t, "t");
  if (!isU32(dkLen) || dkLen < 4)
    throw new RangeError('"dkLen" must be 4..');
  _checkOutputLength(dkLen, "dkLen");
  if (!isU32(p) || p < 1 || p >= Math.pow(2, 24))
    throw new RangeError('"p" must be 1..2^24');
  if (!isU32(m))
    throw new RangeError('"m" must be 0..2^32');
  if (!isU32(t) || t < 1)
    throw new RangeError('"t" (iterations) must be 1..2^32');
  if (onProgress !== void 0 && typeof onProgress !== "function")
    throw new TypeError('"onProgress" must be a function');
  anumber(asyncTick, "asyncTick");
  if (!isU32(m) || m < 8 * p)
    throw new RangeError('"m" (memory) must be at least 8*p bytes');
  anumber(version, "version");
  if (version !== 16 && version !== 19)
    throw new RangeError('"version" must be 0x10 or 0x13, got ' + version);
  return merged;
}
function argon2InitialHash(password, salt, type, opts) {
  const ownedInputs = [];
  const BUF = new Uint32Array(1);
  const BUF8 = u8(BUF);
  let h;
  let H0;
  let succeeded = false;
  const rememberOwned = (input, bytes) => {
    if (typeof input === "string")
      ownedInputs.push(bytes);
    return bytes;
  };
  try {
    const passwordBytes = rememberOwned(password, kdfInputToBytes(password, "password"));
    const saltBytes = rememberOwned(salt, kdfInputToBytes(salt, "salt"));
    if (!isU32(passwordBytes.length))
      throw new RangeError('"password" must be less of length 1..4Gb');
    if (!isU32(saltBytes.length) || saltBytes.length < 8)
      throw new RangeError('"salt" must be of length 8..4Gb');
    if (!Object.values(AT).includes(type))
      throw new Error('"type" was invalid');
    let { p, dkLen, m, t, version, key, personalization, maxmem, onProgress, asyncTick } = argon2Opts(opts);
    const keyInput = key;
    key = rememberOwned(keyInput, abytesOrZero(keyInput, "key"));
    const personalizationInput = personalization;
    personalization = rememberOwned(personalizationInput, abytesOrZero(personalizationInput, "personalization"));
    if (!isU32(key.length))
      throw new RangeError('"key" must be of length 0..4Gb');
    if (!isU32(personalization.length))
      throw new RangeError('"personalization" must be of length 0..4Gb');
    h = blake2b.create();
    for (let item of [p, dkLen, m, t, version, type]) {
      BUF[0] = swap8IfBE(item);
      h.update(BUF8);
    }
    for (let i of [passwordBytes, saltBytes, key, personalization]) {
      BUF[0] = swap8IfBE(i.length);
      h.update(BUF8).update(i);
    }
    H0 = new Uint32Array(18);
    h.digestInto(u8(H0));
    succeeded = true;
    return { H0, p, dkLen, m, t, version, maxmem, onProgress, asyncTick };
  } finally {
    if (h)
      h.destroy();
    clean(BUF, ...ownedInputs);
    if (!succeeded && H0)
      clean(H0);
  }
}
function argon2Init(password, salt, type, opts) {
  const { H0, p, dkLen, m, t, version, maxmem, onProgress, asyncTick } = argon2InitialHash(password, salt, type, opts);
  let B;
  try {
    const lanes = p;
    const mP = 4 * p * Math.floor(m / (ARGON2_SYNC_POINTS * p));
    const laneLen = Math.floor(mP / p);
    const segmentLen = Math.floor(laneLen / ARGON2_SYNC_POINTS);
    const memUsed = mP * 1024;
    anumber(maxmem, "maxmem");
    if (!isU32(maxmem))
      throw new RangeError('"maxmem" expected <2**32, got ' + maxmem);
    if (memUsed > maxmem)
      throw new RangeError('"maxmem" limit was hit: memUsed(mP*1024)=' + memUsed + ", maxmem=" + maxmem);
    if (dkLen > maxmem)
      throw new RangeError('"maxmem" limit was hit: dkLen=' + dkLen + ", maxmem=" + maxmem);
    B = new Int32Array(memUsed / 4);
    for (let l = 0; l < p; l++) {
      const i = 256 * laneLen * l;
      H0[17] = swap8IfBE(l);
      for (let j = 0; j < 2; j++) {
        H0[16] = swap8IfBE(j);
        const block2 = Hp(H0, 1024);
        try {
          B.set(swap32IfBE(u32(block2)), i + j * 256);
        } finally {
          clean(block2);
        }
      }
    }
    let perBlock;
    if (onProgress) {
      const totalBlock = t * ARGON2_SYNC_POINTS * p * segmentLen - 2 * p;
      const callbackPer = Math.max(Math.floor(totalBlock / 1e4), 1);
      let blockCnt = 0;
      perBlock = () => {
        blockCnt++;
        if (onProgress && (!(blockCnt % callbackPer) || blockCnt === totalBlock))
          onProgress(blockCnt / totalBlock);
      };
    }
    return { type, mP, p, t, version, B, laneLen, lanes, segmentLen, dkLen, perBlock, asyncTick };
  } catch (error) {
    if (B)
      clean(B);
    throw error;
  } finally {
    clean(H0);
  }
}
function argon2Output(B, p, laneLen, dkLen) {
  const B_final = new Uint32Array(256);
  try {
    for (let l = 0; l < p; l++)
      for (let j = 0; j < 256; j++)
        B_final[j] ^= B[256 * (laneLen * l + laneLen - 1) + j];
    return Hp(swap32IfBE(B_final), dkLen);
  } finally {
    clean(B_final);
  }
}
function argon2(type, password, salt, opts) {
  const address = new Int32Array(4 * 256);
  const ctx = argon2Init(password, salt, type, opts);
  const { mP, p, t, version, B, laneLen, lanes, segmentLen, perBlock } = ctx;
  try {
    address[256 + 6] = mP;
    address[256 + 8] = t;
    address[256 + 10] = type;
    for (let r = 0; r < t; r++) {
      const xorOut = r > 0 && version === 19;
      address[256 + 0] = r;
      for (let s = 0; s < ARGON2_SYNC_POINTS; s++) {
        address[256 + 4] = s;
        const dataIndependent = type == AT.Argon2i || type == AT.Argon2id && r === 0 && s < 2;
        for (let l = 0; l < p; l++) {
          address[256 + 2] = l;
          address[256 + 12] = 0;
          let startPos = 0;
          if (r === 0 && s === 0) {
            startPos = 2;
            if (dataIndependent) {
              address[256 + 12]++;
              block(address, 256, 2 * 256, 3 * 256, false);
              block(address, 3 * 256, 2 * 256, 0, false);
            }
          }
          const laneStart = l * laneLen;
          const laneEnd = laneStart + laneLen - 1;
          let offset = laneStart + s * segmentLen + startPos;
          let prev = offset === laneStart ? laneEnd : offset - 1;
          for (let index = startPos; index < segmentLen; index++, offset++) {
            if (perBlock) {
              clean(A2_BUF);
              perBlock();
            }
            let randL, randH;
            if (dataIndependent) {
              const i128 = index & 127;
              if (i128 === 0) {
                address[256 + 12]++;
                block(address, 256, 2 * 256, 3 * 256, false);
                block(address, 3 * 256, 2 * 256, 0, false);
              }
              randL = address[2 * i128] >>> 0;
              randH = address[2 * i128 + 1] >>> 0;
            } else {
              const T = 256 * prev;
              randL = B[T] >>> 0;
              randH = B[T + 1] >>> 0;
            }
            const refLane = r === 0 && s === 0 ? l : lanes === 1 ? 0 : randH % lanes;
            const refPos = indexAlpha(r, s, laneLen, segmentLen, index, randL, refLane === l);
            const refBlock = laneLen * refLane + refPos;
            block(B, 256 * prev, 256 * refBlock, offset * 256, xorOut);
            prev = offset;
          }
        }
      }
    }
    return argon2Output(B, p, laneLen, ctx.dkLen);
  } finally {
    clean(A2_BUF, address, B);
  }
}
var argon2id = (password, salt, opts = {}) => argon2(AT.Argon2id, password, salt, opts);
async function argon2Async(type, password, salt, opts) {
  const address = new Int32Array(4 * 256);
  const ctx = argon2Init(password, salt, type, opts);
  const { mP, p, t, version, B, laneLen, lanes, segmentLen, perBlock, asyncTick } = ctx;
  try {
    address[256 + 6] = mP;
    address[256 + 8] = t;
    address[256 + 10] = type;
    let ts = Date.now();
    for (let r = 0; r < t; r++) {
      const xorOut = r > 0 && version === 19;
      address[256 + 0] = r;
      for (let s = 0; s < ARGON2_SYNC_POINTS; s++) {
        address[256 + 4] = s;
        const dataIndependent = type == AT.Argon2i || type == AT.Argon2id && r === 0 && s < 2;
        for (let l = 0; l < p; l++) {
          address[256 + 2] = l;
          address[256 + 12] = 0;
          let startPos = 0;
          if (r === 0 && s === 0) {
            startPos = 2;
            if (dataIndependent) {
              address[256 + 12]++;
              block(address, 256, 2 * 256, 3 * 256, false);
              block(address, 3 * 256, 2 * 256, 0, false);
            }
          }
          const laneStart = l * laneLen;
          const laneEnd = laneStart + laneLen - 1;
          let offset = laneStart + s * segmentLen + startPos;
          let prev = offset === laneStart ? laneEnd : offset - 1;
          for (let index = startPos; index < segmentLen; index++, offset++) {
            if (perBlock) {
              clean(A2_BUF);
              perBlock();
            }
            let randL, randH;
            if (dataIndependent) {
              const i128 = index & 127;
              if (i128 === 0) {
                address[256 + 12]++;
                block(address, 256, 2 * 256, 3 * 256, false);
                block(address, 3 * 256, 2 * 256, 0, false);
              }
              randL = address[2 * i128] >>> 0;
              randH = address[2 * i128 + 1] >>> 0;
            } else {
              const T = 256 * prev;
              randL = B[T] >>> 0;
              randH = B[T + 1] >>> 0;
            }
            const refLane = r === 0 && s === 0 ? l : lanes === 1 ? 0 : randH % lanes;
            const refPos = indexAlpha(r, s, laneLen, segmentLen, index, randL, refLane === l);
            const refBlock = laneLen * refLane + refPos;
            block(B, 256 * prev, 256 * refBlock, offset * 256, xorOut);
            prev = offset;
            const diff = Date.now() - ts;
            if (diff >= 0 && diff < asyncTick)
              continue;
            clean(A2_BUF);
            await nextTick();
            ts = Date.now();
          }
        }
      }
    }
    return argon2Output(B, p, laneLen, ctx.dkLen);
  } finally {
    clean(A2_BUF, address, B);
  }
}
var argon2idAsync = (password, salt, opts = {}) => argon2Async(AT.Argon2id, password, salt, opts);
export {
  argon2id,
  argon2idAsync
};
