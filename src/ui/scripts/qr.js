// Pure JS ISO/IEC 18004 QR Code Generator (Byte mode, ECC Level M, Versions 1-14)
const QR_GF_EXP = new Uint8Array(512);
const QR_GF_LOG = new Uint8Array(256);
(function initQRGalois() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    QR_GF_EXP[i] = x;
    QR_GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) QR_GF_EXP[i] = QR_GF_EXP[i - 255];
})();

function qrMul(a, b) {
  return a === 0 || b === 0 ? 0 : QR_GF_EXP[QR_GF_LOG[a] + QR_GF_LOG[b]];
}

function qrRSGenerator(ecCount) {
  let poly = [1];
  for (let i = 0; i < ecCount; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = QR_GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= qrMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function qrRSDivide(data, ecCount) {
  const gen = qrRSGenerator(ecCount);
  const msg = data.slice();
  for (let i = 0; i < ecCount; i++) msg.push(0);
  for (let i = 0; i < data.length; i++) {
    const factor = msg[i];
    if (factor === 0) continue;
    for (let j = 0; j < gen.length; j++) {
      msg[i + j] ^= qrMul(gen[j], factor);
    }
  }
  return msg.slice(data.length);
}

// [totalDataCodewords, ecPerBlock, blocksGroup1, dataPerBlockG1, blocksGroup2, dataPerBlockG2] for ECC Level M
const QR_SPEC_M = [
  null,
  [16, 10, 1, 16, 0, 0],
  [28, 16, 1, 28, 0, 0],
  [44, 26, 1, 44, 0, 0],
  [64, 18, 2, 32, 0, 0],
  [86, 24, 2, 43, 0, 0],
  [108, 16, 4, 27, 0, 0],
  [124, 18, 4, 31, 0, 0],
  [154, 22, 2, 38, 2, 39],
  [182, 22, 3, 36, 2, 37],
  [216, 26, 4, 43, 1, 44],
  [254, 30, 1, 50, 4, 51],
  [290, 22, 6, 36, 2, 37],
  [334, 22, 8, 37, 1, 38],
  [365, 24, 4, 40, 5, 41]
];

const QR_ALIGN_POS = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66]
];

function qrBitStream(bytes, version) {
  const spec = QR_SPEC_M[version];
  const totalDataBits = spec[0] * 8;
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, version >= 10 ? 16 : 8);
  for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);
  const terminator = Math.min(4, totalDataBits - bits.length);
  for (let i = 0; i < terminator; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (bits.length < totalDataBits) {
    pushBits(padBytes[padIdx % 2], 8);
    padIdx++;
  }
  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    codewords.push(b);
  }
  const blocks = [];
  const ecBlocks = [];
  const [, ecPerBlock, b1, d1, b2, d2] = spec;
  let offset = 0;
  for (let i = 0; i < b1; i++) {
    const slice = codewords.slice(offset, offset + d1);
    offset += d1;
    blocks.push(slice);
    ecBlocks.push(qrRSDivide(slice, ecPerBlock));
  }
  for (let i = 0; i < b2; i++) {
    const slice = codewords.slice(offset, offset + d2);
    offset += d2;
    blocks.push(slice);
    ecBlocks.push(qrRSDivide(slice, ecPerBlock));
  }
  const interleaved = [];
  const maxDataLen = Math.max(d1, d2);
  for (let col = 0; col < maxDataLen; col++) {
    for (let row = 0; row < blocks.length; row++) {
      if (col < blocks[row].length) interleaved.push(blocks[row][col]);
    }
  }
  for (let col = 0; col < ecPerBlock; col++) {
    for (let row = 0; row < ecBlocks.length; row++) {
      interleaved.push(ecBlocks[row][col]);
    }
  }
  const outBits = [];
  for (let i = 0; i < interleaved.length; i++) {
    const byte = interleaved[i];
    for (let b = 7; b >= 0; b--) outBits.push((byte >>> b) & 1);
  }
  const remainder = version >= 2 && version <= 6 ? 7 : version >= 14 ? 3 : 0;
  for (let i = 0; i < remainder; i++) outBits.push(0);
  return outBits;
}

function qrBCHFormat(formatBits) {
  let d = formatBits << 10;
  const poly = 0b10100110111;
  for (let i = 14; i >= 10; i--) {
    if ((d >>> i) & 1) d ^= poly << (i - 10);
  }
  return ((formatBits << 10) | d) ^ 0b101010000010010;
}

function qrBCHVersion(version) {
  let d = version << 12;
  const poly = 0b1111100100101;
  for (let i = 17; i >= 12; i--) {
    if ((d >>> i) & 1) d ^= poly << (i - 12);
  }
  return (version << 12) | d;
}

function qrBuildMatrix(text) {
  const bytes = typeof TextEncoder !== 'undefined'
    ? Array.from(new TextEncoder().encode(String(text || '')))
    : Array.from(unescape(encodeURIComponent(String(text || ''))), c => c.charCodeAt(0));
  let version = 1;
  for (; version < QR_SPEC_M.length; version++) {
    const capBits = QR_SPEC_M[version][0] * 8;
    const lenBits = version >= 10 ? 16 : 8;
    if (4 + lenBits + bytes.length * 8 <= capBits) break;
  }
  if (version >= QR_SPEC_M.length) return null;

  const size = version * 4 + 17;
  const grid = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));

  const setModule = (r, c, val, isFunc = true) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    grid[r][c] = val ? 1 : 0;
    if (isFunc) reserved[r][c] = 1;
  };

  const drawFinder = (r0, c0) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = r0 + r, cc = c0 + c;
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
        const on = r >= 0 && r <= 6 && c >= 0 && c <= 6 &&
          (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
        setModule(rr, cc, on, true);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  const align = QR_ALIGN_POS[version];
  for (let i = 0; i < align.length; i++) {
    for (let j = 0; j < align.length; j++) {
      const ar = align[i], ac = align[j];
      if ((ar <= 8 && ac <= 8) || (ar <= 8 && ac >= size - 9) || (ar >= size - 9 && ac <= 8)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const on = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setModule(ar + dr, ac + dc, on, true);
        }
      }
    }
  }

  for (let i = 8; i < size - 8; i++) {
    setModule(6, i, i % 2 === 0, true);
    setModule(i, 6, i % 2 === 0, true);
  }
  setModule(size - 8, 8, 1, true);

  for (let i = 0; i < 9; i++) {
    if (i !== 6) { reserved[8][i] = 1; reserved[i][8] = 1; }
  }
  for (let i = 0; i < 8; i++) {
    reserved[8][size - 1 - i] = 1;
    reserved[size - 1 - i][8] = 1;
  }
  if (version >= 7) {
    const verBits = qrBCHVersion(version);
    for (let i = 0; i < 18; i++) {
      const bit = (verBits >>> i) & 1;
      const r = Math.floor(i / 3), c = size - 11 + (i % 3);
      setModule(r, c, bit, true);
      setModule(c, r, bit, true);
    }
  }

  const stream = qrBitStream(bytes, version);
  let bitIndex = 0;
  let dirUp = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let step = 0; step < size; step++) {
      const r = dirUp ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = col - dx;
        if (!reserved[r][c]) {
          grid[r][c] = bitIndex < stream.length ? stream[bitIndex++] : 0;
        }
      }
    }
    dirUp = !dirUp;
  }

  const maskFns = [
    (r, c) => (r + c) % 2 === 0,
    (r) => r % 2 === 0,
    (_, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2 + (r * c) % 3) === 0,
    (r, c) => (((r * c) % 2 + (r * c) % 3) % 2) === 0,
    (r, c) => (((r + c) % 2 + (r * c) % 3) % 2) === 0
  ];

  let bestMask = 0;
  let bestScore = Infinity;
  let bestGrid = null;

  for (let m = 0; m < 8; m++) {
    const candidate = grid.map((row, r) => row.map((v, c) => reserved[r][c] ? v : (maskFns[m](r, c) ? v ^ 1 : v)));
    // ECC Level M indicator = 00; ISO/IEC 18004 format bits 14 (MSB) .. 0 (LSB)
    const fmt = qrBCHFormat((0b00 << 3) | m);
    for (let i = 0; i < 6; i++) {
      const b = (fmt >>> (14 - i)) & 1;
      candidate[8][i] = b;
      candidate[size - 1 - i][8] = b;
    }
    candidate[8][7] = (fmt >>> 8) & 1;
    candidate[size - 7][8] = (fmt >>> 8) & 1;
    candidate[8][8] = (fmt >>> 7) & 1;
    candidate[8][size - 8] = (fmt >>> 7) & 1;
    candidate[7][8] = (fmt >>> 6) & 1;
    candidate[8][size - 7] = (fmt >>> 6) & 1;
    for (let i = 0; i < 6; i++) {
      const b = (fmt >>> (5 - i)) & 1;
      candidate[5 - i][8] = b;
      candidate[8][size - 6 + i] = b;
    }

    let score = 0;
    for (let r = 0; r < size; r++) {
      let run = 1;
      for (let c = 1; c < size; c++) {
        if (candidate[r][c] === candidate[r][c - 1]) {
          run++;
          if (run === 5) score += 3;
          else if (run > 5) score += 1;
        } else run = 1;
      }
    }
    for (let c = 0; c < size; c++) {
      let run = 1;
      for (let r = 1; r < size; r++) {
        if (candidate[r][c] === candidate[r - 1][c]) {
          run++;
          if (run === 5) score += 3;
          else if (run > 5) score += 1;
        } else run = 1;
      }
    }
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = candidate[r][c];
        if (v === candidate[r][c + 1] && v === candidate[r + 1][c] && v === candidate[r + 1][c + 1]) score += 3;
      }
    }
    let darkCount = 0;
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) if (candidate[r][c]) darkCount++;
    }
    const pct = Math.abs((darkCount * 100) / (size * size) - 50);
    score += Math.floor(pct / 5) * 10;

    if (score < bestScore) {
      bestScore = score;
      bestMask = m;
      bestGrid = candidate;
    }
  }
  return { size, version, mask: bestMask, modules: bestGrid };
}

function renderQRCodeSVG(text) {
  const qr = qrBuildMatrix(text);
  if (!qr) return '<div class="qr-fallback">链接过长，请直接复制下方订阅地址</div>';
  const quiet = 4;
  const total = qr.size + quiet * 2;
  let path = '';
  for (let r = 0; r < qr.size; r++) {
    let runStart = -1;
    for (let c = 0; c <= qr.size; c++) {
      const on = c < qr.size && qr.modules[r][c] === 1;
      if (on && runStart < 0) runStart = c;
      else if (!on && runStart >= 0) {
        path += 'M' + (runStart + quiet) + ',' + (r + quiet) + 'h' + (c - runStart) + 'v1h-' + (c - runStart) + 'z';
        runStart = -1;
      }
    }
  }
  return '<svg class="qr-svg" viewBox="0 0 ' + total + ' ' + total + '" role="img" aria-label="订阅二维码" shape-rendering="crispEdges">' +
    '<rect width="' + total + '" height="' + total + '" fill="#FFFFFF"></rect>' +
    '<path d="' + path + '" fill="#1D1D1F"></path></svg>';
}
