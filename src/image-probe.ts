import { randomInt } from "node:crypto";
import { deflateSync, crc32 } from "node:zlib";

const digits = [
  [14,17,19,21,25,17,14], [4,12,4,4,4,4,14], [14,17,1,2,4,8,31],
  [30,1,1,14,1,1,30], [2,6,10,18,31,2,2], [31,16,16,30,1,1,30],
  [14,16,16,30,17,17,14], [31,1,2,4,8,8,8], [14,17,17,14,17,17,14],
  [14,17,17,15,1,1,14],
];

function chunk(type: string, data: Buffer) {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const length = Buffer.alloc(4);
  const checksum = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}

export function imageProbe() {
  const code = Array.from({ length: 6 }, () => randomInt(digits.length));
  const scale = 7, spacing = 7, margin = 16;
  const width = (code.length * spacing - 2) * scale + 2 * margin;
  const height = 7 * scale + 2 * margin;
  const stride = width + 1;
  const rows = Buffer.alloc(height * stride, 255);
  for (let y = 0; y < height; y++) rows[y * stride] = 0;
  for (const [offset, digit] of code.entries()) {
    for (const [y, mask] of digits[digit].entries()) {
      for (let x = 0; x < 5; x++) {
        if (!(mask & (16 >> x))) continue;
        for (let dy = 0; dy < scale; dy++) {
          const start = (margin + y * scale + dy) * stride + 1 + margin + (offset * spacing + x) * scale;
          rows.fill(16, start, start + scale);
        }
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  // Deliberately omit text, structuredContent, and PNG textual metadata.
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0)),
  ]);
  return { content: [{ type: "image" as const, mimeType: "image/png", data: png.toString("base64") }] };
}
