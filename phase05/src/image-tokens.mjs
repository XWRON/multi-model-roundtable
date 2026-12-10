// 图片 token 估算（只用于预算预留与上下文窗口判断，不改变模型行为）。
//
// 为什么需要它：适配器原先用 `Buffer.byteLength(JSON.stringify(messages))` 当输入 token。
// 一张 2MB 图片的 base64 约 2.7MB，会被当成 270 万 token，预算闸门必然误拒；
// 而真实图像 token 只跟像素有关，与文件字节数无关。这里按图像格式解析宽高，
// 再按 Qwen-VL 系列的 28×28 patch 口径估算 token。
//
// 估算不是账单：最终以厂商返回的 usage 为准；这里只保证「不把 base64 字节当 token」，
// 并把图片成本纳入预留，避免预算被穿透。

function pngSize(buf) {
  if (buf.length < 24) return null;
  if (buf.toString('ascii', 1, 4) !== 'PNG') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function jpegSize(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let pos = 2;
  while (pos + 9 < buf.length) {
    if (buf[pos] !== 0xff) { pos += 1; continue; }
    const marker = buf[pos + 1];
    // SOF0-SOF15，排除 DHT(C4)、JPG(C8)、DAC(CC)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(pos + 5), width: buf.readUInt16BE(pos + 7) };
    }
    const length = buf.readUInt16BE(pos + 2);
    if (length < 2) return null;
    pos += 2 + length;
  }
  return null;
}

function webpSize(buf) {
  if (buf.length < 30 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null;
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X') {
    const width = 1 + buf.readUIntLE(24, 3);
    const height = 1 + buf.readUIntLE(27, 3);
    return { width, height };
  }
  if (chunk === 'VP8L') {
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8 ') {
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  return null;
}

function gifSize(buf) {
  if (buf.length < 10 || buf.toString('ascii', 0, 3) !== 'GIF') return null;
  return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
}

/** 解析 PNG / JPEG / WebP / GIF 的像素宽高；失败返回 null。 */
export function imageDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return null;
  const size = pngSize(buf) ?? jpegSize(buf) ?? webpSize(buf) ?? gifSize(buf);
  if (!size || !size.width || !size.height) return null;
  return size;
}

/**
 * 图像 token 估算。Qwen-VL 口径：每 28×28 像素块约 1 token，加 2 个边界 token。
 * 未知格式/解析失败时返回 null，由调用方按保守口径兜底。
 */
export function estimateImageTokens(buf) {
  const size = imageDimensions(buf);
  if (!size) return null;
  return Math.ceil(size.width / 28) * Math.ceil(size.height / 28) + 2;
}
