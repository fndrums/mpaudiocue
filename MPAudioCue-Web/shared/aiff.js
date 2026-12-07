// Minimal AIFF / AIFF-C decoder. Chromium's built-in decoder cannot read AIFF,
// so we parse it ourselves. Supports 8/16/24/32-bit PCM (big- or little-endian 'sowt')
// and 32/64-bit float ('fl32' / 'fl64').

export function isAiff(bytes) {
  if (!bytes || bytes.length < 12) return false;
  const tag = (o) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  return tag(0) === 'FORM' && (tag(8) === 'AIFF' || tag(8) === 'AIFC');
}

// 80-bit IEEE 754 extended → number
function readExtended(view, off) {
  const expon = view.getUint16(off) ;
  const hi = view.getUint32(off + 2);
  const lo = view.getUint32(off + 6);
  const sign = expon & 0x8000 ? -1 : 1;
  const e = expon & 0x7fff;
  if (e === 0 && hi === 0 && lo === 0) return 0;
  if (e === 0x7fff) return sign * Infinity;
  return sign * (hi * Math.pow(2, e - 16383 - 31) + lo * Math.pow(2, e - 16383 - 63));
}

/**
 * @param {Uint8Array} bytes
 * @returns {{sampleRate:number, channels:Float32Array[], length:number}}
 */
export function decodeAiff(bytes) {
  if (!isAiff(bytes)) throw new Error('Not an AIFF file');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  const isAifc = tag(8) === 'AIFC';
  let off = 12;
  let numChannels = 0, numFrames = 0, bits = 0, sampleRate = 0, compression = 'NONE';
  let ssndOffset = -1, ssndSize = 0;
  while (off + 8 <= bytes.length) {
    const id = tag(off);
    const size = view.getUint32(off + 4);
    const body = off + 8;
    if (id === 'COMM') {
      numChannels = view.getInt16(body);
      numFrames = view.getUint32(body + 2);
      bits = view.getInt16(body + 6);
      sampleRate = readExtended(view, body + 8);
      if (isAifc && size >= 22) compression = tag(body + 18);
    } else if (id === 'SSND') {
      const dataOffset = view.getUint32(body);
      ssndOffset = body + 8 + dataOffset;
      ssndSize = Math.min(size - 8 - dataOffset, bytes.length - ssndOffset);
    }
    off = body + size + (size & 1); // chunks are padded to even length
  }
  if (!numChannels || !sampleRate || ssndOffset < 0) throw new Error('AIFF file is missing required chunks');

  let littleEndian = false, isFloat = false;
  switch (compression) {
    case 'NONE': case 'twos': break;
    case 'sowt': littleEndian = true; break;
    case 'fl32': case 'FL32': isFloat = true; bits = 32; break;
    case 'fl64': case 'FL64': isFloat = true; bits = 64; break;
    default: throw new Error(`Unsupported AIFF-C compression "${compression}"`);
  }
  const bytesPerSample = Math.ceil(bits / 8);
  if (![1, 2, 3, 4, 8].includes(bytesPerSample)) throw new Error(`Unsupported AIFF bit depth ${bits}`);
  const frameBytes = bytesPerSample * numChannels;
  const frames = Math.min(numFrames, Math.floor(ssndSize / frameBytes));
  const channels = Array.from({ length: numChannels }, () => new Float32Array(frames));

  let p = ssndOffset;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < numChannels; c++) {
      let v;
      if (isFloat) {
        v = bits === 32 ? view.getFloat32(p, littleEndian) : view.getFloat64(p, littleEndian);
      } else if (bytesPerSample === 1) {
        v = view.getInt8(p) / 128;
      } else if (bytesPerSample === 2) {
        v = view.getInt16(p, littleEndian) / 32768;
      } else if (bytesPerSample === 3) {
        const b0 = bytes[p], b1 = bytes[p + 1], b2 = bytes[p + 2];
        let x = littleEndian ? (b2 << 16) | (b1 << 8) | b0 : (b0 << 16) | (b1 << 8) | b2;
        if (x & 0x800000) x -= 0x1000000;
        v = x / 8388608;
      } else {
        v = view.getInt32(p, littleEndian) / 2147483648;
      }
      channels[c][i] = v;
      p += bytesPerSample;
    }
  }
  return { sampleRate, channels, length: frames };
}
