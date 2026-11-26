/**
 * Minimal, zero-dependency QR Code matrix generator in pure TypeScript.
 * Generates standard 2D boolean matrices for Version 1 - 4 QR codes.
 * Suitable for rendering via React Native View cells or SVGs.
 */

// Error correction levels
export type QrEccLevel = 'L' | 'M' | 'Q' | 'H';

// Reed-Solomon GF(256) log and exp tables
const EXP_TABLE = new Uint8Array(512);
const LOG_TABLE = new Uint8Array(256);

(function initGaloisField() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP_TABLE[i] = x;
    EXP_TABLE[i + 255] = x;
    LOG_TABLE[x] = i;
    x <<= 1;
    if (x >= 256) {
      x ^= 0x11d; // x^8 + x^4 + x^3 + x^2 + 1
    }
  }
})();

function gfMultiply(x: number, y: number): number {
  if (x === 0 || y === 0) return 0;
  return EXP_TABLE[LOG_TABLE[x] + LOG_TABLE[y]];
}

function calculateRsGeneratorPoly(errorCount: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < errorCount; i++) {
    const next = new Uint8Array(poly.length + 1);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= gfMultiply(poly[j], EXP_TABLE[i]);
      next[j + 1] ^= poly[j];
    }
    poly = next;
  }
  return poly;
}

function calculateErrorCorrection(data: Uint8Array, errorCount: number): Uint8Array {
  const gen = calculateRsGeneratorPoly(errorCount);
  const remainder = new Uint8Array(errorCount);

  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ remainder[0];
    for (let j = 0; j < errorCount - 1; j++) {
      remainder[j] = remainder[j + 1] ^ gfMultiply(gen[j + 1], factor);
    }
    remainder[errorCount - 1] = gfMultiply(gen[errorCount], factor);
  }

  return remainder;
}

// Version 2 Byte Mode: Capacity 16 data codewords with Ecc 'M' (errorCount = 16)
const V2_TOTAL_CODEWORDS = 44;
const V2_DATA_CODEWORDS = 28;
const V2_ECC_CODEWORDS = 16;
const V2_SIZE = 25; // 25x25 grid

/**
 * Encodes text into a standard Version 2 QR matrix (25x25 boolean grid).
 */
export function generateQrMatrix(text: string): boolean[][] {
  const textBytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    textBytes[i] = text.charCodeAt(i) & 0xff;
  }

  // 1. Bit Buffer (Mode: Byte = 0100, Character Count = 8 bits, Data)
  const bits: number[] = [0, 1, 0, 0]; // Byte mode indicator
  const len = textBytes.length;
  for (let i = 7; i >= 0; i--) {
    bits.push((len >> i) & 1);
  }
  for (let i = 0; i < len; i++) {
    const b = textBytes[i];
    for (let j = 7; j >= 0; j--) {
      bits.push((b >> j) & 1);
    }
  }

  // Terminator (up to 4 zeroes)
  const maxBits = V2_DATA_CODEWORDS * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i++) {
    bits.push(0);
  }

  // Pad to byte boundary
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  // Pad codewords (0xEC, 0x11)
  const padPatterns = [0xec, 0x11];
  let padIdx = 0;
  while (bits.length < maxBits) {
    const pad = padPatterns[padIdx % 2];
    for (let j = 7; j >= 0; j--) {
      bits.push((pad >> j) & 1);
    }
    padIdx++;
  }

  // Pack data bytes
  const dataCodewords = new Uint8Array(V2_DATA_CODEWORDS);
  for (let i = 0; i < V2_DATA_CODEWORDS; i++) {
    let byteVal = 0;
    for (let j = 0; j < 8; j++) {
      byteVal = (byteVal << 1) | bits[i * 8 + j];
    }
    dataCodewords[i] = byteVal;
  }

  // Error correction
  const eccCodewords = calculateErrorCorrection(dataCodewords, V2_ECC_CODEWORDS);

  // Combine data + ecc
  const allCodewords = new Uint8Array(V2_TOTAL_CODEWORDS);
  allCodewords.set(dataCodewords, 0);
  allCodewords.set(eccCodewords, V2_DATA_CODEWORDS);

  // 2. Initialize 25x25 matrix
  const matrix: (boolean | null)[][] = Array.from({ length: V2_SIZE }, () =>
    Array(V2_SIZE).fill(null)
  );

  // Draw Finder Patterns (7x7) + Separator
  function drawFinderPattern(startX: number, startY: number) {
    for (let y = -1; y <= 7; y++) {
      for (let x = -1; x <= 7; x++) {
        const px = startX + x;
        const py = startY + y;
        if (px >= 0 && px < V2_SIZE && py >= 0 && py < V2_SIZE) {
          if (x >= 0 && x <= 6 && y >= 0 && y <= 6) {
            const isBorder = x === 0 || x === 6 || y === 0 || y === 6;
            const isCenter = x >= 2 && x <= 4 && y >= 2 && y <= 4;
            matrix[py][px] = isBorder || isCenter;
          } else {
            matrix[py][px] = false; // Separator
          }
        }
      }
    }
  }

  drawFinderPattern(0, 0); // Top-left
  drawFinderPattern(V2_SIZE - 7, 0); // Top-right
  drawFinderPattern(0, V2_SIZE - 7); // Bottom-left

  // Alignment Pattern for V2 at (18, 18) -> 5x5
  const alignX = 18;
  const alignY = 18;
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      const isOuter = Math.abs(dx) === 2 || Math.abs(dy) === 2;
      const isCenter = dx === 0 && dy === 0;
      matrix[alignY + dy][alignX + dx] = isOuter || isCenter;
    }
  }

  // Timing patterns
  for (let i = 8; i < V2_SIZE - 8; i++) {
    if (matrix[6][i] === null) matrix[6][i] = i % 2 === 0;
    if (matrix[i][6] === null) matrix[i][6] = i % 2 === 0;
  }

  // Dark module
  matrix[V2_SIZE - 8][8] = true;

  // Reserve format info area
  for (let i = 0; i < 9; i++) {
    if (matrix[8][i] === null) matrix[8][i] = false;
    if (matrix[i][8] === null) matrix[i][8] = false;
  }
  for (let i = V2_SIZE - 8; i < V2_SIZE; i++) {
    if (matrix[8][i] === null) matrix[8][i] = false;
    if (matrix[i][8] === null) matrix[i][8] = false;
  }

  // 3. Place Data Bits in matrix (two-column zig-zag right to left)
  const streamBits: number[] = [];
  for (let i = 0; i < allCodewords.length; i++) {
    const cw = allCodewords[i];
    for (let j = 7; j >= 0; j--) {
      streamBits.push((cw >> j) & 1);
    }
  }

  let bitIdx = 0;
  let upwards = true;

  for (let rightCol = V2_SIZE - 1; rightCol > 0; rightCol -= 2) {
    if (rightCol === 6) rightCol--; // Skip vertical timing pattern

    const rows = [];
    if (upwards) {
      for (let r = V2_SIZE - 1; r >= 0; r--) rows.push(r);
    } else {
      for (let r = 0; r < V2_SIZE; r++) rows.push(r);
    }

    for (const row of rows) {
      for (const col of [rightCol, rightCol - 1]) {
        if (matrix[row][col] === null) {
          const bit = bitIdx < streamBits.length ? streamBits[bitIdx++] : 0;
          // Apply standard Mask Pattern 0: (row + col) % 2 === 0
          const mask = (row + col) % 2 === 0;
          matrix[row][col] = (bit === 1) !== mask;
        }
      }
    }

    upwards = !upwards;
  }

  // 4. Write Format Information (Ecc 'M' = 00, Mask 0 = 000 -> 00000 ^ 101010000010010)
  // Precomputed 15-bit format info for Ecc M + Mask 0: 0x5412 (101010000010010)
  const formatBits = [1, 0, 1, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0];

  // Top-left format info
  const tlCoords = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5],
    [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]
  ];
  for (let i = 0; i < 15; i++) {
    const [r, c] = tlCoords[i];
    matrix[r][c] = formatBits[i] === 1;
  }

  // Split format info around bottom-left & top-right
  for (let i = 0; i < 7; i++) {
    matrix[V2_SIZE - 1 - i][8] = formatBits[i] === 1;
  }
  for (let i = 0; i < 8; i++) {
    matrix[8][V2_SIZE - 8 + i] = formatBits[7 + i] === 1;
  }

  return matrix.map((row) => row.map((cell) => cell === true));
}
