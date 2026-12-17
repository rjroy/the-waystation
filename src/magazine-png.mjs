import { createHash } from "node:crypto";
import { crc32, inflateSync } from "node:zlib";

export const isMagazinePngDimension = value => Number.isInteger(value) && value >= 1 && value <= 2048;
const maxBytes = 512 * 1024;
const signature = Buffer.from("89504e470d0a1a0a", "hex");
const channels = new Map([[0, 1], [2, 3], [3, 1], [4, 2], [6, 4]]);
const invalid = () => { throw new Error("Invalid magazine illustration PNG"); };

function paeth(left, above, diagonal) {
  const estimate = left + above - diagonal;
  const a = Math.abs(estimate - left);
  const b = Math.abs(estimate - above);
  const c = Math.abs(estimate - diagonal);
  return a <= b && a <= c ? left : b <= c ? above : diagonal;
}

function validateScanlines(compressed, width, height, color, depth, paletteSize) {
  const bitsPerPixel = channels.get(color) * depth;
  const stride = Math.ceil(width * bitsPerPixel / 8) + 1;
  const size = stride * height;
  const { buffer: rows, engine } = inflateSync(compressed, { maxOutputLength: size, info: true });
  if (rows.length !== size || engine.bytesWritten !== compressed.length) invalid();

  for (let offset = 0; offset < size; offset += stride) {
    const filter = rows[offset];
    if (filter > 4) invalid();
    if (color !== 3 || paletteSize === 2 ** depth) continue;
    // Indexed samples can reference missing palette entries. Unfilter each row
    // in place first; indexed pixels use one byte of filter history even when packed.
    for (let i = offset + 1; i < offset + stride; i++) {
      const left = i > offset + 1 ? rows[i - 1] : 0;
      const above = offset > 0 ? rows[i - stride] : 0;
      const diagonal = offset > 0 && i > offset + 1 ? rows[i - stride - 1] : 0;
      const prediction = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? above :
        filter === 3 ? Math.floor((left + above) / 2) : paeth(left, above, diagonal);
      rows[i] += prediction;
    }
    const mask = (1 << depth) - 1;
    for (let x = 0; x < width; x++) {
      const bit = x * depth;
      const sample = (rows[offset + 1 + (bit >> 3)] >> (8 - depth - (bit & 7))) & mask;
      if (sample >= paletteSize) invalid();
    }
  }
}

function validTransparency(data, color, depth, paletteSize) {
  if (color === 3) return data.length > 0 && data.length <= paletteSize;
  if (!((color === 0 && data.length === 2) || (color === 2 && data.length === 6))) return false;
  for (let i = 0; i < data.length; i += 2) {
    if (data.readUInt16BE(i) >= 2 ** depth) return false;
  }
  return true;
}

// Accept a narrow PNG derivative format, not arbitrary source art: one
// noninterlaced frame, <=8 bits/sample, no metadata beyond pixel transparency.
export function validateMagazinePng(encoded, { digest, width, height }) {
  if (!isMagazinePngDimension(width) || !isMagazinePngDimension(height) ||
      typeof encoded !== "string" || encoded.length > 4 * Math.ceil(maxBytes / 3)) invalid();
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length > maxBytes || bytes.toString("base64") !== encoded ||
      !bytes.subarray(0, 8).equals(signature) ||
      createHash("sha256").update(bytes).digest("hex") !== digest) invalid();

  const idat = [];
  let depth, color, paletteSize = 0, hasTransparency = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const start = offset + 8;
    const end = start + length;
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) invalid();
    const type = bytes.toString("latin1", offset + 4, start);
    const data = bytes.subarray(start, end);
    if (offset === 8) {
      if (type !== "IHDR" || length !== 13 || data.readUInt32BE(0) !== width ||
          data.readUInt32BE(4) !== height || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) invalid();
      depth = data[8];
      color = data[9];
      if (!channels.has(color) || !(depth === 8 || ([0, 3].includes(color) && [1, 2, 4].includes(depth)))) invalid();
    } else if (type === "PLTE") {
      if (paletteSize || hasTransparency || idat.length || ![2, 3, 6].includes(color) ||
          !length || length % 3 !== 0 || length > 3 * (color === 3 ? 2 ** depth : 256)) invalid();
      paletteSize = length / 3;
    } else if (type === "tRNS") {
      if (hasTransparency || idat.length || !validTransparency(data, color, depth, paletteSize)) invalid();
      hasTransparency = true;
    } else if (type === "IDAT") {
      if (color === 3 && !paletteSize) invalid();
      idat.push(data);
    } else if (type === "IEND" && length === 0 && idat.length && end + 4 === bytes.length) {
      validateScanlines(Buffer.concat(idat), width, height, color, depth, paletteSize);
      return;
    } else invalid();
    offset = end + 4;
  }
  invalid();
}
