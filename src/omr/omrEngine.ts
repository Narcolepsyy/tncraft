import {
  AnswerKey,
  AppSettings,
  BubbleCoord,
  Contest,
  LowConfidenceItem,
  MCQChoice,
  Point2D,
  TFChoice,
  TFQuestionAnswer,
} from '../types';
import {
  buildSheetGeometry,
  CANONICAL_H,
  CANONICAL_W,
  FIDUCIAL_CENTERS,
} from '../sheets/sheetLayouts';
import {
  computePaperGrade,
  GradeComputation,
  matchAnswerKey,
  normalizeNumericAnswer,
} from './grading';

export interface CornerQuad {
  tl: Point2D;
  tr: Point2D;
  br: Point2D;
  bl: Point2D;
}

export interface MinistryBgdConstellation {
  hTL: Point2D;
  hTM: Point2D;
  hTR: Point2D;
  mL: Point2D;
  mM: Point2D;
  mR: Point2D;
  bL: Point2D;
  bR: Point2D;
  outerQuad: CornerQuad;
}

export interface ScanResult {
  cornersDetected: boolean;
  corners: CornerQuad;
  sbd: string;
  examCode: string;
  mcqAnswers: MCQChoice[];
  tfAnswers: TFQuestionAnswer[];
  shortAnswers: string[];
  grade: GradeComputation;
  lowConfidenceItems?: LowConfidenceItem[];
  annotatedDataUrl: string;
}

interface FiducialBlob {
  cx: number;
  cy: number;
  area: number;
  w: number;
  h: number;
  fillRatio: number;
  contrast: number;
}

/**
 * Compute 3x3 projective homography H mapping canonical destination (x, y) -> source image (u, v)
 */
export function computeHomography(dst: Point2D[], src: Point2D[]): number[] {
  const A: number[][] = [];
  const B: number[] = [];

  for (let i = 0; i < 4; i++) {
    const x = dst[i].x;
    const y = dst[i].y;
    const u = src[i].x;
    const v = src[i].y;
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    B.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    B.push(v);
  }

  // Gaussian elimination with partial pivoting (8x8)
  const n = 8;
  for (let col = 0; col < n; col++) {
    let maxRow = col;
    let maxVal = Math.abs(A[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(A[r][col]);
      if (v > maxVal) {
        maxVal = v;
        maxRow = r;
      }
    }
    [A[col], A[maxRow]] = [A[maxRow], A[col]];
    [B[col], B[maxRow]] = [B[maxRow], B[col]];

    const pivot = A[col][col] || 1e-12;
    for (let c = col; c < n; c++) A[col][c] /= pivot;
    B[col] /= pivot;

    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = A[r][col];
      if (factor === 0) continue;
      for (let c = col; c < n; c++) A[r][c] -= factor * A[col][c];
      B[r] -= factor * B[col];
    }
  }

  return [B[0], B[1], B[2], B[3], B[4], B[5], B[6], B[7], 1];
}

/**
 * Local flat-field illumination flattening + dynamic-range normalization on warped paper regions.
 * Estimates a smooth paper-background brightness surface via coarse block-wise 85th percentiles
 * so simultaneous lamp glare and deep hand shadows on the same sheet flatten to uniform bright paper.
 */
export function normalizeIlluminationRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): Uint8ClampedArray {
  const total = width * height;
  if (total === 0) return rgba;

  // 1. Coarse grid 85th-percentile local paper brightness estimation (immune to dark bubbles)
  const gx = Math.max(4, Math.min(20, Math.round(width / 64)));
  const gy = Math.max(4, Math.min(20, Math.round(height / 64)));
  const cellW = width / gx;
  const cellH = height / gy;
  const bgGrid = new Float32Array(gx * gy);
  const bins = new Uint32Array(32);

  let minBg = 255;
  let maxBg = 0;

  for (let cy = 0; cy < gy; cy++) {
    const y0 = Math.floor(cy * cellH);
    const y1 = Math.min(height, Math.ceil((cy + 1) * cellH));
    for (let cx = 0; cx < gx; cx++) {
      const x0 = Math.floor(cx * cellW);
      const x1 = Math.min(width, Math.ceil((cx + 1) * cellW));
      bins.fill(0);
      let cnt = 0;
      for (let y = y0; y < y1; y += 2) {
        const rowOff = y * width;
        for (let x = x0; x < x1; x += 2) {
          const p = (rowOff + x) * 4;
          const g = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
          bins[g >> 3]++;
          cnt++;
        }
      }
      const target = Math.floor(cnt * 0.85);
      let acc = 0;
      let val = 235;
      for (let b = 0; b < 32; b++) {
        acc += bins[b];
        if (acc >= target) {
          val = Math.min(255, b * 8 + 4);
          break;
        }
      }
      bgGrid[cy * gx + cx] = val;
      if (val < minBg) minBg = val;
      if (val > maxBg) maxBg = val;
    }
  }

  let working: Uint8ClampedArray = rgba;

  // Apply flat-field illumination division when there is uneven shadow/glare OR dim ambient light
  if (maxBg - minBg > 18 || minBg < 192) {
    // 3x3 smooth pass on the coarse background grid so gain transitions have zero block seams
    const smoothGrid = new Float32Array(gx * gy);
    for (let cy = 0; cy < gy; cy++) {
      for (let cx = 0; cx < gx; cx++) {
        let wSum = 0;
        let vSum = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = Math.max(0, Math.min(gy - 1, cy + dy));
          for (let dx = -1; dx <= 1; dx++) {
            const nx = Math.max(0, Math.min(gx - 1, cx + dx));
            const w = (dx === 0 ? 2 : 1) * (dy === 0 ? 2 : 1);
            vSum += bgGrid[ny * gx + nx] * w;
            wSum += w;
          }
        }
        smoothGrid[cy * gx + cx] = vSum / wSum;
      }
    }

    const flat = new Uint8ClampedArray(rgba.length);
    for (let y = 0; y < height; y++) {
      const fy = y / cellH - 0.5;
      const iy0 = Math.max(0, Math.min(gy - 1, Math.floor(fy)));
      const iy1 = Math.max(0, Math.min(gy - 1, iy0 + 1));
      const wy = Math.max(0, Math.min(1, fy - iy0));
      const rowOff = y * width;

      for (let x = 0; x < width; x++) {
        const fx = x / cellW - 0.5;
        const ix0 = Math.max(0, Math.min(gx - 1, Math.floor(fx)));
        const ix1 = Math.max(0, Math.min(gx - 1, ix0 + 1));
        const wx = Math.max(0, Math.min(1, fx - ix0));

        const b00 = smoothGrid[iy0 * gx + ix0];
        const b10 = smoothGrid[iy0 * gx + ix1];
        const b01 = smoothGrid[iy1 * gx + ix0];
        const b11 = smoothGrid[iy1 * gx + ix1];
        const localBg =
          (b00 * (1 - wx) + b10 * wx) * (1 - wy) + (b01 * (1 - wx) + b11 * wx) * wy;

        const gain = Math.min(3.6, 238 / Math.max(28, localBg));
        const p = (rowOff + x) * 4;
        flat[p] = Math.min(255, Math.round(rgba[p] * gain));
        flat[p + 1] = Math.min(255, Math.round(rgba[p + 1] * gain));
        flat[p + 2] = Math.min(255, Math.round(rgba[p + 2] * gain));
        flat[p + 3] = rgba[p + 3];
      }
    }
    working = flat;
  }

  // 2. Final black-point / washed-out haze stretch if dynamic range is still compressed
  const hist = new Uint32Array(256);
  for (let i = 0, p = 0; i < total; i++, p += 4) {
    const g = (working[p] * 77 + working[p + 1] * 150 + working[p + 2] * 29) >> 8;
    hist[g]++;
  }

  const lowTarget = Math.floor(total * 0.015);
  const highTarget = Math.floor(total * 0.985);
  let pLow = 0;
  let pHigh = 255;
  let acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= lowTarget) {
      pLow = v;
      break;
    }
  }
  acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= highTarget) {
      pHigh = v;
      break;
    }
  }

  const span = pHigh - pLow;
  if (span < 18 || (pLow <= 32 && pHigh >= 215)) {
    return working;
  }

  const out = new Uint8ClampedArray(working.length);
  const scale = 240 / span;
  for (let p = 0; p < working.length; p += 4) {
    out[p] = Math.max(0, Math.min(255, Math.round((working[p] - pLow) * scale + 8)));
    out[p + 1] = Math.max(0, Math.min(255, Math.round((working[p + 1] - pLow) * scale + 8)));
    out[p + 2] = Math.max(0, Math.min(255, Math.round((working[p + 2] - pLow) * scale + 8)));
    out[p + 3] = working[p + 3];
  }
  return out;
}

export interface FrameQualityReport {
  brightness: number;
  sharpness: number;
  lowLight: boolean;
  blurry: boolean;
}

/**
 * Fast O(W*H/4) live camera frame diagnostics for ambient light & motion blur.
 */
export function assessFrameQuality(
  gray: Uint8Array,
  width: number,
  height: number
): FrameQualityReport {
  if (width < 8 || height < 8) {
    return { brightness: 128, sharpness: 20, lowLight: false, blurry: false };
  }
  let lumSum = 0;
  let lapSum = 0;
  let count = 0;

  // Measure central 70% region where the answer sheet sits
  const x0 = Math.max(2, Math.floor(width * 0.15));
  const x1 = Math.min(width - 3, Math.ceil(width * 0.85));
  const y0 = Math.max(2, Math.floor(height * 0.15));
  const y1 = Math.min(height - 3, Math.ceil(height * 0.85));

  for (let y = y0; y <= y1; y += 2) {
    const rowOff = y * width;
    for (let x = x0; x <= x1; x += 2) {
      const idx = rowOff + x;
      const c = gray[idx];
      lumSum += c;
      const lap = Math.abs(
        4 * c - gray[idx - 1] - gray[idx + 1] - gray[idx - width] - gray[idx + width]
      );
      lapSum += lap;
      count++;
    }
  }

  const brightness = count > 0 ? Math.round(lumSum / count) : 128;
  const sharpness = count > 0 ? Number((lapSum / count).toFixed(2)) : 20;
  return {
    brightness,
    sharpness,
    lowLight: brightness < 78,
    blurry: sharpness < 7.5,
  };
}

/**
 * Bradley-Roth fast O(W*H) integral-image local adaptive threshold with O(1) 3x3 high-ISO denoising.
 * Returns binary mask (1 = dark ink, 0 = light paper), denoised grayscale array, and local background mean.
 */
export function adaptiveThresholdImage(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  sensitivity = 0.84,
  windowDivisor = 28
): { gray: Uint8Array; binary: Uint8Array; localMean: Uint8Array } {
  const rawGray = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < rawGray.length; i++, p += 4) {
    rawGray[i] = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
  }

  const integral = new Float64Array((width + 1) * (height + 1));
  const stride = width + 1;
  for (let y = 1; y <= height; y++) {
    let rowSum = 0;
    const srcOff = (y - 1) * width;
    const dstOff = y * stride;
    const prevOff = (y - 1) * stride;
    for (let x = 1; x <= width; x++) {
      rowSum += rawGray[srcOff + x - 1];
      integral[dstOff + x] = integral[prevOff + x] + rowSum;
    }
  }

  const gray = new Uint8Array(width * height);
  const binary = new Uint8Array(width * height);
  const localMean = new Uint8Array(width * height);
  const s2 = Math.max(8, Math.round(Math.min(width, height) / windowDivisor));

  for (let y = 0; y < height; y++) {
    const y1 = Math.max(0, y - s2);
    const y2 = Math.min(height - 1, y + s2);
    const ny1 = Math.max(0, y - 1);
    const ny2 = Math.min(height - 1, y + 1);
    for (let x = 0; x < width; x++) {
      const x1 = Math.max(0, x - s2);
      const x2 = Math.min(width - 1, x + s2);
      const count = (x2 - x1 + 1) * (y2 - y1 + 1);
      const sum =
        integral[(y2 + 1) * stride + (x2 + 1)] -
        integral[y1 * stride + (x2 + 1)] -
        integral[(y2 + 1) * stride + x1] +
        integral[y1 * stride + x1];

      // 3x3 box denoise via integral table (suppresses high-ISO camera grain in low light)
      const nx1 = Math.max(0, x - 1);
      const nx2 = Math.min(width - 1, x + 1);
      const nCount = (nx2 - nx1 + 1) * (ny2 - ny1 + 1);
      const nSum =
        integral[(ny2 + 1) * stride + (nx2 + 1)] -
        integral[ny1 * stride + (nx2 + 1)] -
        integral[(ny2 + 1) * stride + nx1] +
        integral[ny1 * stride + nx1];
      const denoised = nSum / nCount;

      const idx = y * width + x;
      gray[idx] = Math.round(denoised);
      localMean[idx] = Math.round(sum / count);
      binary[idx] = denoised * count < sum * sensitivity ? 1 : 0;
    }
  }

  return { gray, binary, localMean };
}

/**
 * Extract solid dark square fiducial candidates that sit on bright paper background,
 * rejecting dark keyboard keys, monitor bezels, and hollow text/bubbles.
 */
function extractSquareFiducials(
  binary: Uint8Array,
  gray: Uint8Array | undefined,
  width: number,
  height: number
): FiducialBlob[] {
  const visited = new Uint8Array(width * height);
  const blobs: FiducialBlob[] = [];
  const minDim = Math.min(width, height);
  const minSide = Math.max(6, minDim * 0.012);
  const maxSide = minDim * 0.11;
  const qx = new Int32Array(width * height);

  // Estimate 90th-percentile bright paper level so dim/shadowed rooms adapt darkCutoff automatically
  let darkCutoff = 145;
  if (gray && gray.length > 0) {
    const hist = new Uint32Array(256);
    const step = Math.max(1, Math.floor(gray.length / 16000));
    let samples = 0;
    for (let i = 0; i < gray.length; i += step) {
      hist[gray[i]]++;
      samples++;
    }
    const target90 = Math.floor(samples * 0.9);
    let acc = 0;
    let p90 = 200;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= target90) {
        p90 = v;
        break;
      }
    }
    darkCutoff = Math.max(60, Math.min(165, Math.round(p90 * 0.68)));
  }

  for (let y = 2; y < height - 2; y += 2) {
    for (let x = 2; x < width - 2; x += 2) {
      const startIdx = y * width + x;
      if (!binary[startIdx] || visited[startIdx]) continue;
      if (gray && gray[startIdx] > darkCutoff) continue;

      let head = 0;
      let tail = 0;
      qx[tail++] = startIdx;
      visited[startIdx] = 1;

      let minX = x;
      let maxX = x;
      let minY = y;
      let maxY = y;
      let sumX = 0;
      let sumY = 0;
      let area = 0;

      while (head < tail) {
        const idx = qx[head++];
        const py = Math.floor(idx / width);
        const px = idx - py * width;
        area++;
        sumX += px;
        sumY += py;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;

        if (
          px > 0 &&
          binary[idx - 1] &&
          !visited[idx - 1] &&
          (!gray || gray[idx - 1] <= darkCutoff + 6)
        ) {
          visited[idx - 1] = 1;
          qx[tail++] = idx - 1;
        }
        if (
          px + 1 < width &&
          binary[idx + 1] &&
          !visited[idx + 1] &&
          (!gray || gray[idx + 1] <= darkCutoff + 6)
        ) {
          visited[idx + 1] = 1;
          qx[tail++] = idx + 1;
        }
        if (
          py > 0 &&
          binary[idx - width] &&
          !visited[idx - width] &&
          (!gray || gray[idx - width] <= darkCutoff + 6)
        ) {
          visited[idx - width] = 1;
          qx[tail++] = idx - width;
        }
        if (
          py + 1 < height &&
          binary[idx + width] &&
          !visited[idx + width] &&
          (!gray || gray[idx + width] <= darkCutoff + 6)
        ) {
          visited[idx + width] = 1;
          qx[tail++] = idx + width;
        }
      }

      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      if (bw < minSide || bh < minSide || bw > maxSide || bh > maxSide) continue;
      const aspect = bw / bh;
      if (aspect < 0.62 || aspect > 1.6) continue;
      const fillRatio = area / (bw * bh);
      if (fillRatio < 0.62) continue;

      let contrast = 100;
      if (gray) {
        const pad = Math.max(5, Math.round(Math.max(bw, bh) * 0.45));
        const sx1 = Math.max(0, minX - pad);
        const sx2 = Math.min(width - 1, maxX + pad);
        const sy1 = Math.max(0, minY - pad);
        const sy2 = Math.min(height - 1, maxY + pad);

        let inSum = 0;
        let inCnt = 0;
        let outSum = 0;
        let outCnt = 0;

        for (let py = sy1; py <= sy2; py += 2) {
          for (let px = sx1; px <= sx2; px += 2) {
            const g = gray[py * width + px];
            if (px >= minX && px <= maxX && py >= minY && py <= maxY) {
              inSum += g;
              inCnt++;
            } else {
              outSum += g;
              outCnt++;
            }
          }
        }
        const innerMean = inCnt > 0 ? inSum / inCnt : 0;
        const surroundMean = outCnt > 0 ? outSum / outCnt : 255;
        contrast = surroundMean - innerMean;
        // Relative Weber contrast: rejects dark keyboard keys on dark chassis while keeping shadowed paper fiducials
        const minContrast = Math.max(20, surroundMean * 0.25);
        if (surroundMean < 46 || contrast < minContrast || innerMean > surroundMean * 0.56) {
          continue;
        }
      }

      blobs.push({
        cx: sumX / area,
        cy: sumY / area,
        area,
        w: bw,
        h: bh,
        fillRatio,
        contrast,
      });
    }
  }

  return blobs;
}

/**
 * Recognize the Vietnamese Ministry BGD-2025 printed answer sheet's 6/7-fiducial constellation
 * at ANY rotation (0°, 90°, 180° upside-down, 270°, or tilted) AND with 1-fiducial occlusion recovery:
 * - Middle collinear horizontal triad (mL, mM at ~0.673, mR) — chiral asymmetry uniquely resolves rotation!
 * - Bottom pair (bL, bR) at ~1.05 * |mR - mL| along sheet-down (+v) from (mL, mR)
 * - Header SBD top-left fiducial hTM at ~0.45 * |mR - mL| along sheet-up (-v) from mM (plus optional hTL)
 */
export function detectMinistryBgdConstellation(
  blobs: FiducialBlob[],
  width: number,
  height = width
): MinistryBgdConstellation | null {
  if (blobs.length < 5) return null;

  const sortedByArea = [...blobs].sort((a, b) => b.area - a.area);
  // Anchor reference fiducial area to the 2nd largest square so filled circular bubbles
  // on 4-corner TNCraft sheets (fillRatio <= pi/4 = 0.785, smaller area) never masquerade as fiducials.
  const refArea = sortedByArea[Math.min(1, sortedByArea.length - 1)].area;
  const major = blobs.filter(
    (b) => b.area >= refArea * 0.45 && b.area <= refArea * 2.2 && b.fillRatio >= 0.8
  );
  if (major.length < 5) return null;

  const minSpan = Math.min(width, height) * 0.36;
  let best: { score: number; result: MinistryBgdConstellation } | null = null;

  for (let i = 0; i < major.length; i++) {
    const mL = major[i];
    for (let j = 0; j < major.length; j++) {
      if (i === j) continue;
      const mR = major[j];
      const dx = mR.cx - mL.cx;
      const dy = mR.cy - mL.cy;
      const span = Math.hypot(dx, dy);
      // Rotation-invariant span check (allows 0°, 90°, 180°, 270°, and tilted captures)
      if (span < minSpan) continue;

      const ux = dx / span;
      const uy = dy / span;
      // Right-hand downward normal in sheet coordinates
      const vx = -uy;
      const vy = ux;

      // Find collinear middle-right SBD bottom anchor mM at t in [0.58, 0.76] (canonical 0.673)
      let mMBlob: FiducialBlob | null = null;
      let bestMidErr = Infinity;
      for (const b of major) {
        if (b === mL || b === mR) continue;
        const rx = b.cx - mL.cx;
        const ry = b.cy - mL.cy;
        const t = (rx * ux + ry * uy) / span;
        const perp = Math.abs(rx * vx + ry * vy) / span;
        if (t >= 0.58 && t <= 0.76 && perp <= 0.032) {
          const err = Math.abs(t - 0.673) + perp * 2;
          if (err < bestMidErr) {
            bestMidErr = err;
            mMBlob = b;
          }
        }
      }

      const findNearNormal = (
        originX: number,
        originY: number,
        minDistRatio: number,
        maxDistRatio: number,
        latTolRatio: number
      ): FiducialBlob | null => {
        let pick: FiducialBlob | null = null;
        let bestScore = -Infinity;
        for (const b of major) {
          if (b === mL || b === mR || b === mMBlob) continue;
          const rx = b.cx - originX;
          const ry = b.cy - originY;
          const vProj = (rx * vx + ry * vy) / span;
          const uProj = Math.abs(rx * ux + ry * uy) / span;
          if (vProj >= minDistRatio && vProj <= maxDistRatio && uProj <= latTolRatio) {
            const sc = b.fillRatio * 50 + b.contrast - uProj * 200;
            if (sc > bestScore) {
              bestScore = sc;
              pick = b;
            }
          }
        }
        return pick;
      };

      const bLBlob = findNearNormal(mL.cx, mL.cy, 0.85, 1.32, 0.095);
      const bRBlob = findNearNormal(mR.cx, mR.cy, 0.85, 1.32, 0.095);
      const hTLBlob = findNearNormal(mL.cx, mL.cy, -0.58, -0.32, 0.085);

      let mMPt: Point2D | null = mMBlob ? { x: mMBlob.cx, y: mMBlob.cy } : null;
      let hTMBlob: FiducialBlob | null = null;
      let occludedCount = 0;

      if (mMBlob) {
        hTMBlob = findNearNormal(mMBlob.cx, mMBlob.cy, -0.58, -0.32, 0.085);
      } else if (bLBlob && bRBlob) {
        // Occlusion fallback: mM itself is covered by a thumb/staple — find hTM above mL->mR at t~0.673
        let bestHtmErr = Infinity;
        for (const b of major) {
          if (b === mL || b === mR || b === bLBlob || b === bRBlob || b === hTLBlob) continue;
          const rx = b.cx - mL.cx;
          const ry = b.cy - mL.cy;
          const t = (rx * ux + ry * uy) / span;
          const vProj = (rx * vx + ry * vy) / span;
          if (t >= 0.58 && t <= 0.76 && vProj >= -0.58 && vProj <= -0.32) {
            const err = Math.abs(t - 0.673);
            if (err < bestHtmErr) {
              bestHtmErr = err;
              hTMBlob = b;
            }
          }
        }
        if (hTMBlob) {
          const rx = hTMBlob.cx - mL.cx;
          const ry = hTMBlob.cy - mL.cy;
          const t = (rx * ux + ry * uy) / span;
          mMPt = { x: mL.cx + t * dx, y: mL.cy + t * dy };
          bestMidErr = Math.abs(t - 0.673);
          occludedCount += 1;
        }
      }

      if (!mMPt) continue;

      // Resolve 1 missing corner among {bL, bR, hTM} via parallelogram completion
      let bLPt: Point2D | null = bLBlob ? { x: bLBlob.cx, y: bLBlob.cy } : null;
      let bRPt: Point2D | null = bRBlob ? { x: bRBlob.cx, y: bRBlob.cy } : null;
      let hTMPt: Point2D | null = hTMBlob ? { x: hTMBlob.cx, y: hTMBlob.cy } : null;

      if (!bLPt && bRPt && hTMPt && occludedCount === 0) {
        bLPt = { x: mL.cx + (bRPt.x - mR.cx), y: mL.cy + (bRPt.y - mR.cy) };
        occludedCount += 1;
      } else if (!bRPt && bLPt && hTMPt && occludedCount === 0) {
        bRPt = { x: mR.cx + (bLPt.x - mL.cx), y: mR.cy + (bLPt.y - mL.cy) };
        occludedCount += 1;
      } else if (!hTMPt && bLPt && bRPt && occludedCount === 0) {
        if (hTLBlob) {
          hTMPt = { x: mMPt.x + (hTLBlob.cx - mL.cx), y: mMPt.y + (hTLBlob.cy - mL.cy) };
          occludedCount += 1;
        } else {
          // Extrapolate header height (~0.435 * body height) if both header markers were occluded
          const bodyDownX = (bLPt.x - mL.cx + (bRPt.x - mR.cx)) * 0.5;
          const bodyDownY = (bLPt.y - mL.cy + (bRPt.y - mR.cy)) * 0.5;
          hTMPt = { x: mMPt.x - bodyDownX * 0.435, y: mMPt.y - bodyDownY * 0.435 };
          occludedCount += 2;
        }
      }

      if (!bLPt || !bRPt || !hTMPt || occludedCount > 1) continue;

      // Sanity check bottom span consistency with middle span (prevents false parallelogram hallucinations)
      const bottomSpan = Math.hypot(bRPt.x - bLPt.x, bRPt.y - bLPt.y);
      if (bottomSpan < span * 0.72 || bottomSpan > span * 1.38) continue;

      const upVecX = hTMPt.x - mMPt.x;
      const upVecY = hTMPt.y - mMPt.y;

      const hTL: Point2D = hTLBlob
        ? { x: hTLBlob.cx, y: hTLBlob.cy }
        : { x: mL.cx + upVecX, y: mL.cy + upVecY };
      const hTR: Point2D = { x: mR.cx + upVecX, y: mR.cy + upVecY };

      const contrastSum =
        mL.contrast +
        mR.contrast +
        (mMBlob?.contrast ?? 40) +
        (bLBlob?.contrast ?? 40) +
        (bRBlob?.contrast ?? 40) +
        (hTMBlob?.contrast ?? 40) +
        (hTLBlob ? hTLBlob.contrast * 0.6 : 0);

      // Strongly prefer complete 6/7-fiducial detections over 5-fiducial occluded fallbacks
      const completenessBonus = (occludedCount === 0 ? 700 : 0) + (hTLBlob ? 180 : 0);
      const score = span + contrastSum * 0.5 + completenessBonus - bestMidErr * 320;

      if (!best || score > best.score) {
        best = {
          score,
          result: {
            hTL,
            hTM: hTMPt,
            hTR,
            mL: { x: mL.cx, y: mL.cy },
            mM: mMPt,
            mR: { x: mR.cx, y: mR.cy },
            bL: bLPt,
            bR: bRPt,
            outerQuad: {
              tl: hTL,
              tr: hTR,
              br: bRPt,
              bl: bLPt,
            },
          },
        };
      }
    }
  }

  return best ? best.result : null;
}

/**
 * Automatically locate sheet corners (supporting both Ministry BGD-2025 6/7-fiducial sheets
 * and TNCraft 4-corner fiducial sheets).
 */
export function detectFiducialCorners(
  binary: Uint8Array,
  width: number,
  height: number,
  gray?: Uint8Array
): CornerQuad | null {
  const blobs = extractSquareFiducials(binary, gray, width, height);
  if (blobs.length < 4) return null;

  const ministry = detectMinistryBgdConstellation(blobs, width, height);
  if (ministry) {
    return ministry.outerQuad;
  }

  const pickBestInQuadrant = (
    qxPred: (b: FiducialBlob) => boolean,
    targetX: number,
    targetY: number
  ): FiducialBlob | null => {
    const candidates = blobs.filter(qxPred);
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      const da = Math.hypot(a.cx - targetX, a.cy - targetY) - a.fillRatio * 24 - a.contrast * 0.25;
      const db = Math.hypot(b.cx - targetX, b.cy - targetY) - b.fillRatio * 24 - b.contrast * 0.25;
      return da - db;
    });
    return candidates[0];
  };

  const tl = pickBestInQuadrant((b) => b.cx < width * 0.45 && b.cy < height * 0.45, 0, 0);
  const tr = pickBestInQuadrant((b) => b.cx > width * 0.55 && b.cy < height * 0.45, width, 0);
  const br = pickBestInQuadrant((b) => b.cx > width * 0.55 && b.cy > height * 0.55, width, height);
  const bl = pickBestInQuadrant((b) => b.cx < width * 0.45 && b.cy > height * 0.55, 0, height);

  if (!tl || !tr || !br || !bl) return null;
  if (tr.cx - tl.cx < width * 0.32 || bl.cy - tl.cy < height * 0.32) return null;

  return {
    tl: { x: tl.cx, y: tl.cy },
    tr: { x: tr.cx, y: tr.cy },
    br: { x: br.cx, y: br.cy },
    bl: { x: bl.cx, y: bl.cy },
  };
}

function warpRgbaRegion(
  srcData: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  dstPts: Point2D[],
  srcPts: Point2D[]
): Uint8ClampedArray {
  const H = computeHomography(dstPts, srcPts);
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  for (let y = 0; y < dstH; y++) {
    for (let x = 0; x < dstW; x++) {
      const denom = H[6] * x + H[7] * y + H[8];
      const fx = (H[0] * x + H[1] * y + H[2]) / denom;
      const fy = (H[3] * x + H[4] * y + H[5]) / denom;
      const dstIdx = (y * dstW + x) * 4;
      if (fx >= 0 && fx <= srcW - 1 && fy >= 0 && fy <= srcH - 1) {
        const x0 = Math.floor(fx);
        const y0 = Math.floor(fy);
        const x1 = Math.min(srcW - 1, x0 + 1);
        const y1 = Math.min(srcH - 1, y0 + 1);
        const wx = fx - x0;
        const wy = fy - y0;
        const w00 = (1 - wx) * (1 - wy);
        const w10 = wx * (1 - wy);
        const w01 = (1 - wx) * wy;
        const w11 = wx * wy;

        const i00 = (y0 * srcW + x0) * 4;
        const i10 = (y0 * srcW + x1) * 4;
        const i01 = (y1 * srcW + x0) * 4;
        const i11 = (y1 * srcW + x1) * 4;

        out[dstIdx] = Math.round(
          srcData[i00] * w00 + srcData[i10] * w10 + srcData[i01] * w01 + srcData[i11] * w11
        );
        out[dstIdx + 1] = Math.round(
          srcData[i00 + 1] * w00 +
            srcData[i10 + 1] * w10 +
            srcData[i01 + 1] * w01 +
            srcData[i11 + 1] * w11
        );
        out[dstIdx + 2] = Math.round(
          srcData[i00 + 2] * w00 +
            srcData[i10 + 2] * w10 +
            srcData[i01 + 2] * w01 +
            srcData[i11 + 2] * w11
        );
        out[dstIdx + 3] = 255;
      } else {
        out[dstIdx] = 255;
        out[dstIdx + 1] = 255;
        out[dstIdx + 2] = 255;
        out[dstIdx + 3] = 255;
      }
    }
  }
  return out;
}

function measureCircleFill(
  thresh: { gray: Uint8Array; binary: Uint8Array; localMean: Uint8Array },
  imgW: number,
  imgH: number,
  cx: number,
  cy: number,
  innerR: number
): number {
  const r2 = innerR * innerR;
  const haloIn2 = innerR * 1.55 * (innerR * 1.55);
  const haloOut = innerR * 2.05;
  const haloOut2 = haloOut * haloOut;

  const minX = Math.max(0, Math.floor(cx - haloOut));
  const maxX = Math.min(imgW - 1, Math.ceil(cx + haloOut));
  const minY = Math.max(0, Math.floor(cy - haloOut));
  const maxY = Math.min(imgH - 1, Math.ceil(cy + haloOut));

  let darkPixels = 0;
  let totalPixels = 0;
  let graySum = 0;
  let localSum = 0;
  let haloSum = 0;
  let haloCnt = 0;

  // 4-quadrant accumulators to distinguish a 2D filled bubble disc from a 1D back-page handwriting stroke
  const qGraySum = [0, 0, 0, 0];
  const qCnt = [0, 0, 0, 0];

  for (let py = minY; py <= maxY; py++) {
    const dy = py - cy;
    const dy2 = dy * dy;
    for (let px = minX; px <= maxX; px++) {
      const dx = px - cx;
      const d2 = dx * dx + dy2;
      if (d2 <= r2) {
        totalPixels++;
        const idx = py * imgW + px;
        const g = thresh.gray[idx];
        if (thresh.binary[idx]) darkPixels++;
        graySum += g;
        localSum += thresh.localMean[idx];
        const qi = (dy > 0 ? 2 : 0) + (dx > 0 ? 1 : 0);
        qGraySum[qi] += g;
        qCnt[qi]++;
      } else if (d2 >= haloIn2 && d2 <= haloOut2) {
        haloSum += thresh.gray[py * imgW + px];
        haloCnt++;
      }
    }
  }

  if (totalPixels === 0) return 0;
  const binRatio = darkPixels / totalPixels;
  const meanGray = graySum / totalPixels;
  const baseLocal = localSum / totalPixels;
  // Blend immediate concentric paper halo with local window mean to cancel sharp shadow edges
  const paperRef = Math.max(
    45,
    haloCnt >= 8 ? Math.max(baseLocal, haloSum / haloCnt) * 0.6 + baseLocal * 0.4 : baseLocal
  );

  // 14% show-through dead-zone: back-of-page pen writing bleeding through 70-80gsm paper
  // attenuates paper brightness by ~12-18%, whereas front-page marks drop brightness by 30-75%.
  const rawDrop = Math.max(0, 1 - meanGray / paperRef);
  const relDark = Math.max(0, Math.min(1, (rawDrop - 0.14) / 0.44));

  // Quadrant spatial coverage check: a real shaded bubble darkens >=3 quadrants around the center,
  // whereas a thin pen stroke from the back page or stray line only crosses 1-2 quadrants.
  let activeQuads = 0;
  for (let qi = 0; qi < 4; qi++) {
    if (qCnt[qi] > 0) {
      const qMean = qGraySum[qi] / qCnt[qi];
      if (1 - qMean / paperRef >= 0.16) {
        activeQuads++;
      }
    }
  }
  const spatialFactor = activeQuads >= 3 ? 1.0 : activeQuads === 2 ? 0.65 : 0.38;

  return (binRatio * 0.58 + relDark * 0.42) * spatialFactor;
}

interface SheetCalibration {
  threshold: number;
  markedMedian: number;
  emptyP90: number;
  allowFaintRescue: boolean;
}

/**
 * Local sub-block grid alignment via printed circle-outline trough matching.
 * Compensates for bowed paper, lens distortion, and uneven photocopier stretch per block.
 */
export function snapBlockGridOffset(
  gray: Uint8Array,
  imgW: number,
  imgH: number,
  centers: Array<{ cx: number; cy: number }>,
  ringRx: number,
  ringRy = ringRx,
  maxShift = 6
): { dx: number; dy: number } {
  if (centers.length < 4) return { dx: 0, dy: 0 };

  const samples = 12;
  const bOx = new Float32Array(samples);
  const bOy = new Float32Array(samples);
  const oOx = new Float32Array(samples);
  const oOy = new Float32Array(samples);
  for (let s = 0; s < samples; s++) {
    const a = (s / samples) * Math.PI * 2;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    bOx[s] = ringRx * ca;
    bOy[s] = ringRy * sa;
    oOx[s] = (ringRx + 3.0) * ca;
    oOy[s] = (ringRy + 3.0) * sa;
  }

  // Cap evaluated bubbles to 32 evenly spaced points for <0.3ms execution per block
  const step = Math.max(1, Math.floor(centers.length / 32));
  const evalShift = (dx: number, dy: number): number => {
    let contrastSum = 0;
    let cnt = 0;
    for (let i = 0; i < centers.length; i += step) {
      const cx = centers[i].cx + dx;
      const cy = centers[i].cy + dy;
      let bSum = 0;
      let oSum = 0;
      let valid = 0;
      for (let s = 0; s < samples; s++) {
        const bx = Math.round(cx + bOx[s]);
        const by = Math.round(cy + bOy[s]);
        const ox = Math.round(cx + oOx[s]);
        const oy = Math.round(cy + oOy[s]);
        if (
          bx >= 0 &&
          bx < imgW &&
          by >= 0 &&
          by < imgH &&
          ox >= 0 &&
          ox < imgW &&
          oy >= 0 &&
          oy < imgH
        ) {
          bSum += gray[by * imgW + bx];
          oSum += gray[oy * imgW + ox];
          valid++;
        }
      }
      if (valid >= 8) {
        contrastSum += (oSum - bSum) / valid;
        cnt++;
      }
    }
    return (cnt > 0 ? contrastSum / cnt : 0) - 0.12 * (dx * dx + dy * dy);
  };

  const baseScore = evalShift(0, 0);
  let bestScore = baseScore;
  let bestDx = 0;
  let bestDy = 0;

  for (let dx = -maxShift; dx <= maxShift; dx += 2) {
    for (let dy = -maxShift; dy <= maxShift; dy += 2) {
      const sc = evalShift(dx, dy);
      if (sc > bestScore) {
        bestScore = sc;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }

  const cDx = bestDx;
  const cDy = bestDy;
  for (let dx = cDx - 1; dx <= cDx + 1; dx++) {
    for (let dy = cDy - 1; dy <= cDy + 1; dy++) {
      if (Math.abs(dx) <= maxShift && Math.abs(dy) <= maxShift) {
        const sc = evalShift(dx, dy);
        if (sc > bestScore) {
          bestScore = sc;
          bestDx = dx;
          bestDy = dy;
        }
      }
    }
  }

  // Only accept non-zero shift if a genuine printed ring-border trough beats (0,0) clearly
  if (bestScore > baseScore + 2.2) {
    return { dx: bestDx, dy: bestDy };
  }
  return { dx: 0, dy: 0 };
}

/**
 * Sheet-wide bimodal auto-calibration across all measured bubble groups on the sheet.
 * Learns the exact empty-paper noise/bleed ceiling AND the student's ink darkness on this sheet.
 */
export function calibrateSheetBubbleThresholds(
  groups: Array<Array<{ value: string; score: number }>>
): SheetCalibration {
  const nonPeakScores: number[] = [];
  const peakScores: number[] = [];

  for (const g of groups) {
    if (g.length < 2) continue;
    const sorted = [...g].sort((a, b) => b.score - a.score);
    peakScores.push(sorted[0].score);
    for (let i = 1; i < sorted.length; i++) {
      nonPeakScores.push(sorted[i].score);
    }
  }

  nonPeakScores.sort((a, b) => a - b);
  const emptyP90 =
    nonPeakScores.length >= 10
      ? nonPeakScores[Math.floor(nonPeakScores.length * 0.92)]
      : 0.1;

  // Candidate real marks sit cleanly above the empty-paper 92nd percentile
  const minCandidate = Math.max(0.28, emptyP90 + 0.14);
  const markedScores = peakScores
    .filter((s) => s >= minCandidate)
    .sort((a, b) => a - b);

  if (markedScores.length < 5) {
    return {
      threshold: Math.max(0.32, Math.min(0.42, emptyP90 + 0.15)),
      markedMedian: 0.65,
      emptyP90,
      allowFaintRescue: true,
    };
  }

  const markedMedian = markedScores[Math.floor(markedScores.length * 0.5)];
  const markedP15 = markedScores[Math.floor(markedScores.length * 0.15)];

  // Position threshold cleanly between emptyP90 and the lighter end of real marks (markedP15)
  const noiseFloor = emptyP90 + 0.14;
  const valleyMid = emptyP90 * 0.55 + markedP15 * 0.45;
  const rawThreshold = Math.max(0.29, noiseFloor, valleyMid);
  const threshold = Math.min(0.44, rawThreshold);

  return {
    threshold,
    markedMedian,
    emptyP90,
    // Enable light-HB-pencil rescue ONLY on sheets whose student marks are genuinely light
    allowFaintRescue: markedMedian < 0.56,
  };
}

function pickMarkedChoice(
  items: Array<{ value: string; score: number }>,
  eraseMode: 'normal' | 'high',
  minMarkThreshold = 0.34,
  allowFaintRescue = true
): { value: string; multi: boolean; lowConfidence?: 'faint' | 'erase_residue' } {
  const scored = [...items].sort((a, b) => b.score - a.score);
  if (scored.length === 0) return { value: '', multi: false };
  const top = scored[0];
  const second = scored[1] || { value: '', score: 0 };

  // Compute unselected sibling baseline for faint-pencil & shadow-noise resilience
  const rest = scored.slice(1);
  const medianRest =
    rest.length > 0 ? rest[Math.floor(rest.length / 2)].score : 0;

  // Faint 2B/HB pencil rescue: only used when sheet/question doesn't already have strong high-contrast marks
  if (
    allowFaintRescue &&
    top.score < minMarkThreshold &&
    items.length >= 4 &&
    top.score >= 0.22 &&
    medianRest <= 0.11 &&
    top.score - second.score >= 0.13 &&
    top.score >= second.score * 2.0
  ) {
    return { value: top.value, multi: false, lowConfidence: 'faint' };
  }

  if (top.score < minMarkThreshold) {
    return { value: '', multi: false };
  }

  // Reject uniform shadow/noise floor if every sibling bubble in the group is similarly dark
  if (rest.length >= 2 && medianRest > 0.25 && top.score - medianRest < 0.12) {
    return { value: '', multi: false };
  }

  if (second.score >= minMarkThreshold) {
    const dominanceRatio = eraseMode === 'high' ? 1.22 : 1.42;
    if (top.score >= second.score * dominanceRatio) {
      const eraseResidue = top.score < second.score * 1.65 ? 'erase_residue' : undefined;
      return { value: top.value, multi: false, lowConfidence: eraseResidue };
    }
    return { value: 'MULTI', multi: true };
  }

  const nearThreshold =
    top.score < minMarkThreshold + 0.045
      ? 'faint'
      : second.score >= minMarkThreshold * 0.86 && top.score < second.score * 1.55
        ? 'erase_residue'
        : undefined;

  return { value: top.value, multi: false, lowConfidence: nearThreshold };
}

/**
 * Decode a 4-column Part III Short Numeric question while rejecting back-of-page pen bleed-through
 * in intentionally blank columns (e.g. single-digit answer "8" where columns 2-4 have faint show-through).
 */
function resolvePart3QuestionColumns(
  colGroups: Array<Array<{ value: string; score: number }>>,
  eraseMode: 'normal' | 'high',
  calibration: SheetCalibration
): { cols: string[]; lowConfidenceCols: Array<{ col: number; reason: 'faint' | 'erase_residue' }> } {
  const colPeaks = colGroups.map((g) =>
    g.reduce((max, item) => (item.score > max ? item.score : max), 0)
  );
  const questionPeak = Math.max(...colPeaks, 0);

  // Any secondary column in the same question must be at least 48% as dark as the strongest column
  // in this question AND above the sheet-calibrated threshold.
  const effectiveThreshold = Math.max(
    calibration.threshold,
    calibration.markedMedian * 0.44,
    questionPeak * 0.48
  );
  const allowFaint = calibration.allowFaintRescue && questionPeak < 0.48;

  const lowConfidenceCols: Array<{ col: number; reason: 'faint' | 'erase_residue' }> = [];
  const pickedCols = colGroups.map((group, colIdx) => {
    const res = pickMarkedChoice(group, eraseMode, effectiveThreshold, allowFaint);
    if (res.lowConfidence && res.value && !res.multi) {
      lowConfidenceCols.push({ col: colIdx, reason: res.lowConfidence });
    }
    return res.multi ? '?' : res.value || '';
  });

  // Contiguity enforcement: a valid written number in a 4-column grid cannot have an empty column
  // sandwiched between filled columns (e.g. col0="8", col1="", col2="1" from back-page bleed).
  // Keep only the contiguous run of non-empty columns that contains the highest peak score.
  const nonEmptyIndices = pickedCols
    .map((v, idx) => (v !== '' ? idx : -1))
    .filter((idx) => idx >= 0);

  if (nonEmptyIndices.length > 1) {
    const runs: number[][] = [];
    for (const idx of nonEmptyIndices) {
      const lastRun = runs[runs.length - 1];
      if (!lastRun || idx === lastRun[lastRun.length - 1] + 1) {
        if (!lastRun) runs.push([idx]);
        else lastRun.push(idx);
      } else {
        runs.push([idx]);
      }
    }
    if (runs.length > 1) {
      let bestRun = runs[0];
      let bestRunPeak = -1;
      for (const run of runs) {
        const rp = Math.max(...run.map((cIdx) => colPeaks[cIdx]));
        if (rp > bestRunPeak) {
          bestRunPeak = rp;
          bestRun = run;
        }
      }
      const keepSet = new Set(bestRun);
      return {
        cols: pickedCols.map((v, idx) => (keepSet.has(idx) ? v : '')),
        lowConfidenceCols: lowConfidenceCols.filter((c) => keepSet.has(c.col)),
      };
    }
  }

  return { cols: pickedCols, lowConfidenceCols };
}

/**
 * Dedicated sub-pixel dual-region scanner for real printed Vietnamese Ministry BGD-2025 sheets
 * with flat-field illumination flattening, per-block ring-match micro-alignment,
 * sheet-wide bimodal auto-calibration, and per-bubble confidence diagnostics.
 */
function scanMinistryBgdSheet(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  constellation: MinistryBgdConstellation,
  contest: Contest,
  keys: AnswerKey[],
  settings: Pick<AppSettings, 'eraseMode'>
): ScanResult {
  const ID_W = 400;
  const ID_H = 500;
  const BODY_W = 1000;
  const BODY_H = 1050;

  const idRgba = warpRgbaRegion(
    data,
    width,
    height,
    ID_W,
    ID_H,
    [
      { x: 0, y: 0 },
      { x: ID_W, y: 0 },
      { x: ID_W, y: ID_H },
      { x: 0, y: ID_H },
    ],
    [constellation.hTM, constellation.hTR, constellation.mR, constellation.mM]
  );

  const bodyRgba = warpRgbaRegion(
    data,
    width,
    height,
    BODY_W,
    BODY_H,
    [
      { x: 0, y: 0 },
      { x: BODY_W, y: 0 },
      { x: BODY_W, y: BODY_H },
      { x: 0, y: BODY_H },
    ],
    [constellation.mL, constellation.mR, constellation.bR, constellation.bL]
  );

  const normIdRgba = normalizeIlluminationRgba(idRgba, ID_W, ID_H);
  const normBodyRgba = normalizeIlluminationRgba(bodyRgba, BODY_W, BODY_H);

  // Use 0.79 sensitivity on normalized sheet regions so back-of-page pen show-through (~15% drop)
  // does not trigger binary ink pixels
  const idThresh = adaptiveThresholdImage(normIdRgba, ID_W, ID_H, 0.79, 24);
  const bodyThresh = adaptiveThresholdImage(normBodyRgba, BODY_W, BODY_H, 0.79, 24);

  const overlayBubbles: BubbleCoord[] = [];
  const lowConfidenceItems: LowConfidenceItem[] = [];
  const HEADER_H = 364;
  const mapIdToComposite = (ix: number, iy: number): { cx: number; cy: number } => ({
    cx: 673 + (ix / ID_W) * (1000 - 673),
    cy: (iy / ID_H) * HEADER_H,
  });

  // === PASS 1: Local Sub-Block Ring-Match Alignment + Bubble Score Measurement ===

  // 1a. Snap SBD box (8x10 ovals, printed outline rx=7.0, ry=7.9 in 400x500 space)
  const sbdBasePts: Array<{ cx: number; cy: number }> = [];
  for (let c = 0; c < 8; c++) {
    for (let d = 0; d <= 9; d++) {
      sbdBasePts.push({ cx: 31.5 + c * 27.1, cy: 130.0 + d * 35.6 });
    }
  }
  const sbdShift = snapBlockGridOffset(idThresh.gray, ID_W, ID_H, sbdBasePts, 7.0, 7.9, 5);
  const sbdGroups: Array<Array<{ value: string; score: number; cx: number; cy: number }>> = [];
  for (let c = 0; c < 8; c++) {
    const cx = 31.5 + c * 27.1 + sbdShift.dx;
    const group: Array<{ value: string; score: number; cx: number; cy: number }> = [];
    for (let d = 0; d <= 9; d++) {
      const cy = 130.0 + d * 35.6 + sbdShift.dy;
      const sc = measureCircleFill(idThresh, ID_W, ID_H, cx, cy, 6.0);
      const comp = mapIdToComposite(cx, cy);
      group.push({ value: String(d), score: sc, cx: comp.cx, cy: comp.cy });
      overlayBubbles.push({
        id: `m_sbd_${c}_${d}`,
        section: 'sbd',
        index: c,
        value: String(d),
        cx: comp.cx,
        cy: comp.cy,
        r: 7.5,
      });
    }
    sbdGroups.push(group);
  }

  // 1b. Snap Exam Code box (4x10 ovals)
  const codeBasePts: Array<{ cx: number; cy: number }> = [];
  for (let c = 0; c < 4; c++) {
    for (let d = 0; d <= 9; d++) {
      codeBasePts.push({ cx: 287.5 + c * 26.5, cy: 130.0 + d * 35.6 });
    }
  }
  const codeShift = snapBlockGridOffset(idThresh.gray, ID_W, ID_H, codeBasePts, 7.0, 7.9, 5);
  const codeGroups: Array<Array<{ value: string; score: number; cx: number; cy: number }>> = [];
  for (let c = 0; c < 4; c++) {
    const cx = 287.5 + c * 26.5 + codeShift.dx;
    const group: Array<{ value: string; score: number; cx: number; cy: number }> = [];
    for (let d = 0; d <= 9; d++) {
      const cy = 130.0 + d * 35.6 + codeShift.dy;
      const sc = measureCircleFill(idThresh, ID_W, ID_H, cx, cy, 6.0);
      const comp = mapIdToComposite(cx, cy);
      group.push({ value: String(d), score: sc, cx: comp.cx, cy: comp.cy });
      overlayBubbles.push({
        id: `m_code_${c}_${d}`,
        section: 'examCode',
        index: c,
        value: String(d),
        cx: comp.cx,
        cy: comp.cy,
        r: 7.5,
      });
    }
    codeGroups.push(group);
  }

  // 1c. Snap Part I per 10-question block (printed circle outline r=8.7 in 1000x1050 body)
  const p1Starts = [92.5, 327.5, 559.5, 793.5];
  const choices: MCQChoice[] = ['A', 'B', 'C', 'D'];
  const p1Count = contest.enablePart1 ? Math.min(40, contest.part1Questions) : 0;
  const p1ScanLimit = contest.enablePart1 ? (keys.length === 0 ? 40 : p1Count) : 0;
  const p1BlockShifts = p1Starts.map((startX, blockIdx) => {
    if (blockIdx * 10 >= p1ScanLimit) return { dx: 0, dy: 0 };
    const pts: Array<{ cx: number; cy: number }> = [];
    for (let row = 0; row < 10; row++) {
      for (let oi = 0; oi < 4; oi++) {
        pts.push({ cx: startX + oi * 47.0, cy: 113.2 + row * 24.0 });
      }
    }
    return snapBlockGridOffset(bodyThresh.gray, BODY_W, BODY_H, pts, 8.7, 8.7, 6);
  });

  const p1Groups: Array<Array<{ value: string; score: number; cx: number; cy: number }>> = [];
  for (let q = 0; q < p1ScanLimit; q++) {
    const block = Math.floor(q / 10);
    const row = q % 10;
    const sh = p1BlockShifts[block];
    const cy = 113.2 + row * 24.0 + sh.dy;
    const group: Array<{ value: string; score: number; cx: number; cy: number }> = [];
    for (let oi = 0; oi < 4; oi++) {
      const cx = p1Starts[block] + oi * 47.0 + sh.dx;
      const sc = measureCircleFill(bodyThresh, BODY_W, BODY_H, cx, cy, 6.5);
      group.push({ value: choices[oi], score: sc, cx, cy: HEADER_H + cy });
    }
    p1Groups.push(group);
  }

  // 1d. Snap Part II per 2-question block
  const p2Count = contest.enablePart2 ? Math.min(8, contest.part2Questions) : 0;
  const p2ScanLimit = contest.enablePart2 ? (keys.length === 0 ? 8 : p2Count) : 0;
  const p2BlockShifts = p1Starts.map((startX, blockIdx) => {
    if (blockIdx * 2 >= p2ScanLimit) return { dx: 0, dy: 0 };
    const pts: Array<{ cx: number; cy: number }> = [];
    for (let sIdx = 0; sIdx < 4; sIdx++) {
      for (let col = 0; col < 4; col++) {
        pts.push({ cx: startX + col * 47.0, cy: 461.0 + sIdx * 24.2 });
      }
    }
    return snapBlockGridOffset(bodyThresh.gray, BODY_W, BODY_H, pts, 8.7, 8.7, 6);
  });

  const p2Groups: Array<
    Array<Array<{ value: string; score: number; cx: number; cy: number }>>
  > = [];
  for (let q = 0; q < p2ScanLimit; q++) {
    const block = Math.floor(q / 2);
    const sub = q % 2;
    const sh = p2BlockShifts[block];
    const tx = p1Starts[block] + sub * 2 * 47.0 + sh.dx;
    const fx = tx + 47.0;
    const subGroups: Array<Array<{ value: string; score: number; cx: number; cy: number }>> = [];
    for (let sIdx = 0; sIdx < 4; sIdx++) {
      const cy = 461.0 + sIdx * 24.2 + sh.dy;
      const st = measureCircleFill(bodyThresh, BODY_W, BODY_H, tx, cy, 6.5);
      const sf = measureCircleFill(bodyThresh, BODY_W, BODY_H, fx, cy, 6.5);
      subGroups.push([
        { value: 'T', score: st, cx: tx, cy: HEADER_H + cy },
        { value: 'F', score: sf, cx: fx, cy: HEADER_H + cy },
      ]);
    }
    p2Groups.push(subGroups);
  }

  // 1e. Snap Part III per individual question box (Câu 1..6)
  const p3Count = contest.enablePart3 ? Math.min(6, contest.part3Questions) : 0;
  const p3ScanLimit = contest.enablePart3 ? (keys.length === 0 ? 6 : p3Count) : 0;
  const p3QuestionGroups: Array<{
    colGroups: Array<Array<{ value: string; score: number; cx: number; cy: number }>>;
    overlays: BubbleCoord[];
  }> = [];

  for (let q = 0; q < p3ScanLimit; q++) {
    const qx = 79.0 + q * 150.8;
    const boxPts: Array<{ cx: number; cy: number }> = [];
    for (let col = 0; col < 4; col++) {
      const cx = qx + col * 32.6;
      for (let d = 0; d <= 9; d++) {
        boxPts.push({ cx, cy: 730.0 + d * 25.4 });
      }
    }
    const sh = snapBlockGridOffset(bodyThresh.gray, BODY_W, BODY_H, boxPts, 8.7, 8.7, 6);
    const qOverlays: BubbleCoord[] = [];
    const colGroups: Array<Array<{ value: string; score: number; cx: number; cy: number }>> = [];

    for (let col = 0; col < 4; col++) {
      const cx = qx + col * 32.6 + sh.dx;
      const group: Array<{ value: string; score: number; cx: number; cy: number }> = [];

      if (col === 0) {
        const cyMinus = 679.5 + sh.dy;
        group.push({
          value: '-',
          score: measureCircleFill(bodyThresh, BODY_W, BODY_H, cx, cyMinus, 6.2),
          cx,
          cy: HEADER_H + cyMinus,
        });
        qOverlays.push({
          id: `m_short_${q}_0_-`,
          section: 'short',
          index: q,
          subIndex: col,
          value: '-',
          cx,
          cy: HEADER_H + cyMinus,
          r: 8.0,
        });
      }

      if (col === 1 || col === 2) {
        const cyComma = 704.5 + sh.dy;
        group.push({
          value: ',',
          score: measureCircleFill(bodyThresh, BODY_W, BODY_H, cx, cyComma, 6.2),
          cx,
          cy: HEADER_H + cyComma,
        });
        qOverlays.push({
          id: `m_short_${q}_${col}_,`,
          section: 'short',
          index: q,
          subIndex: col,
          value: ',',
          cx,
          cy: HEADER_H + cyComma,
          r: 8.0,
        });
      }

      for (let d = 0; d <= 9; d++) {
        const cyDigit = 730.0 + d * 25.4 + sh.dy;
        group.push({
          value: String(d),
          score: measureCircleFill(bodyThresh, BODY_W, BODY_H, cx, cyDigit, 6.2),
          cx,
          cy: HEADER_H + cyDigit,
        });
        qOverlays.push({
          id: `m_short_${q}_${col}_${d}`,
          section: 'short',
          index: q,
          subIndex: col,
          value: String(d),
          cx,
          cy: HEADER_H + cyDigit,
          r: 8.0,
        });
      }

      colGroups.push(group);
    }
    p3QuestionGroups.push({ colGroups, overlays: qOverlays });
  }

  // === PASS 2: Sheet-Wide Bimodal Auto-Calibration & Confidence-Tracked Decoding ===
  const allCalibrationGroups: Array<Array<{ value: string; score: number }>> = [
    ...sbdGroups,
    ...codeGroups,
    ...p1Groups.slice(0, p1Count || p1Groups.length),
    ...p2Groups.slice(0, p2Count || p2Groups.length).flat(),
    ...p3QuestionGroups.slice(0, p3Count || p3QuestionGroups.length).flatMap((x) => x.colGroups),
  ];
  const cal = calibrateSheetBubbleThresholds(allCalibrationGroups);

  // Decode SBD
  const sbdCols: string[] = [];
  sbdGroups.forEach((group, c) => {
    const res = pickMarkedChoice(group, settings.eraseMode, cal.threshold, cal.allowFaintRescue);
    if (res.lowConfidence && res.value && !res.multi) {
      const hit = group.find((g) => g.value === res.value);
      lowConfidenceItems.push({
        section: 'sbd',
        label: `SBD cột ${c + 1}`,
        reason: res.lowConfidence,
        cx: hit?.cx,
        cy: hit?.cy,
        r: 7.5,
      });
    }
    sbdCols.push(res.multi ? '?' : res.value);
  });
  const sbd = sbdCols.join('');

  // Decode Exam Code
  const codeCols: string[] = [];
  codeGroups.forEach((group, c) => {
    const res = pickMarkedChoice(group, settings.eraseMode, cal.threshold, cal.allowFaintRescue);
    if (res.lowConfidence && res.value && !res.multi) {
      const hit = group.find((g) => g.value === res.value);
      lowConfidenceItems.push({
        section: 'examCode',
        label: `Mã đề cột ${c + 1}`,
        reason: res.lowConfidence,
        cx: hit?.cx,
        cy: hit?.cy,
        r: 7.5,
      });
    }
    codeCols.push(res.multi ? '?' : res.value);
  });
  const examCode = codeCols.join('');

  // Decode Part I
  const mcqAnswers: MCQChoice[] = [];
  p1Groups.forEach((group, q) => {
    const res = pickMarkedChoice(group, settings.eraseMode, cal.threshold, cal.allowFaintRescue);
    const picked = (res.value as MCQChoice) || '';
    mcqAnswers.push(picked);

    if (q < p1Count && res.lowConfidence && picked && picked !== 'MULTI') {
      const hit = group.find((g) => g.value === picked);
      lowConfidenceItems.push({
        section: 'mcq',
        label: `Phần I Câu ${q + 1}`,
        reason: res.lowConfidence,
        cx: hit?.cx,
        cy: hit?.cy,
        r: 8.5,
      });
    }

    if (q < p1Count || picked !== '') {
      for (const item of group) {
        overlayBubbles.push({
          id: `m_mcq_${q}_${item.value}`,
          section: 'mcq',
          index: q,
          value: item.value,
          cx: item.cx,
          cy: item.cy,
          r: 8.5,
        });
      }
    }
  });
  while (mcqAnswers.length > p1Count && mcqAnswers[mcqAnswers.length - 1] === '') {
    mcqAnswers.pop();
  }

  // Decode Part II
  const tfAnswers: TFQuestionAnswer[] = [];
  const subKeys: Array<keyof TFQuestionAnswer> = ['a', 'b', 'c', 'd'];
  p2Groups.forEach((subGroups, q) => {
    const item: TFQuestionAnswer = { a: '', b: '', c: '', d: '' };
    subGroups.forEach((group, sIdx) => {
      const res = pickMarkedChoice(group, settings.eraseMode, cal.threshold, cal.allowFaintRescue);
      const picked = (res.value as TFChoice) || '';
      item[subKeys[sIdx]] = picked;

      if (q < p2Count && res.lowConfidence && picked && picked !== 'MULTI') {
        const hit = group.find((g) => g.value === picked);
        lowConfidenceItems.push({
          section: 'tf',
          label: `Phần II Câu ${q + 1}${subKeys[sIdx]}`,
          reason: res.lowConfidence,
          cx: hit?.cx,
          cy: hit?.cy,
          r: 8.5,
        });
      }
    });

    const hasAnyTf = item.a !== '' || item.b !== '' || item.c !== '' || item.d !== '';
    if (q < p2Count || hasAnyTf) {
      subGroups.forEach((group, sIdx) => {
        for (const entry of group) {
          overlayBubbles.push({
            id: `m_tf_${q}_${sIdx}_${entry.value}`,
            section: 'tf',
            index: q,
            subIndex: sIdx,
            value: entry.value,
            cx: entry.cx,
            cy: entry.cy,
            r: 8.5,
          });
        }
      });
    }
    tfAnswers.push(item);
  });
  while (
    tfAnswers.length > p2Count &&
    tfAnswers[tfAnswers.length - 1].a === '' &&
    tfAnswers[tfAnswers.length - 1].b === '' &&
    tfAnswers[tfAnswers.length - 1].c === '' &&
    tfAnswers[tfAnswers.length - 1].d === ''
  ) {
    tfAnswers.pop();
  }

  // Decode Part III
  const shortAnswers: string[] = [];
  p3QuestionGroups.forEach(({ colGroups, overlays }, q) => {
    const { cols, lowConfidenceCols } = resolvePart3QuestionColumns(
      colGroups,
      settings.eraseMode,
      cal
    );
    const str = cols.join('');

    if (q < p3Count && lowConfidenceCols.length > 0) {
      for (const lc of lowConfidenceCols) {
        const pickedVal = cols[lc.col];
        const hit = colGroups[lc.col].find((g) => g.value === pickedVal);
        lowConfidenceItems.push({
          section: 'short',
          label: `Phần III Câu ${q + 1}`,
          reason: lc.reason,
          cx: hit?.cx,
          cy: hit?.cy,
          r: 8.0,
        });
      }
    }

    if (q < p3Count || str !== '') {
      overlayBubbles.push(...overlays);
    }
    shortAnswers.push(str);
  });
  while (shortAnswers.length > p3Count && shortAnswers[shortAnswers.length - 1] === '') {
    shortAnswers.pop();
  }

  const grade = computePaperGrade(
    contest,
    keys,
    sbd,
    examCode,
    mcqAnswers,
    tfAnswers,
    shortAnswers,
    0
  );

  if (lowConfidenceItems.length > 0) {
    const uniqueLabels = [...new Set(lowConfidenceItems.map((x) => x.label))];
    const preview =
      uniqueLabels.slice(0, 4).join(', ') +
      (uniqueLabels.length > 4 ? ` (+${uniqueLabels.length - 4})` : '');
    grade.warnings.push({
      kind: 'low_confidence',
      message: `Borderline / faint or erased mark(s) — quick check: ${preview}`,
    });
  }

  // Build composite 1000x1414 RGBA:
  // - Top-left (673x364): Student metadata box [hTL, hTM, mM, mL]
  // - Top-right (327x364): Exact ID box [hTM, hTR, mR, mM] so SBD/Code rings align 1:1
  // - Bottom (1000x1050): Body [mL, mR, bR, bL]
  const compositeRgba = new Uint8ClampedArray(CANONICAL_W * CANONICAL_H * 4);
  const LEFT_W = 673;
  const RIGHT_W = CANONICAL_W - LEFT_W;

  const headerLeftRgba = warpRgbaRegion(
    data,
    width,
    height,
    LEFT_W,
    HEADER_H,
    [
      { x: 0, y: 0 },
      { x: LEFT_W, y: 0 },
      { x: LEFT_W, y: HEADER_H },
      { x: 0, y: HEADER_H },
    ],
    [constellation.hTL, constellation.hTM, constellation.mM, constellation.mL]
  );

  const headerRightRgba = warpRgbaRegion(
    data,
    width,
    height,
    RIGHT_W,
    HEADER_H,
    [
      { x: 0, y: 0 },
      { x: RIGHT_W, y: 0 },
      { x: RIGHT_W, y: HEADER_H },
      { x: 0, y: HEADER_H },
    ],
    [constellation.hTM, constellation.hTR, constellation.mR, constellation.mM]
  );

  for (let y = 0; y < HEADER_H; y++) {
    const rowDst = y * CANONICAL_W * 4;
    compositeRgba.set(
      headerLeftRgba.subarray(y * LEFT_W * 4, (y + 1) * LEFT_W * 4),
      rowDst
    );
    compositeRgba.set(
      headerRightRgba.subarray(y * RIGHT_W * 4, (y + 1) * RIGHT_W * 4),
      rowDst + LEFT_W * 4
    );
  }
  compositeRgba.set(bodyRgba, CANONICAL_W * HEADER_H * 4);

  const annotatedDataUrl = renderAnnotatedOverlay(
    compositeRgba,
    overlayBubbles,
    keys,
    sbd,
    examCode,
    mcqAnswers,
    tfAnswers,
    shortAnswers,
    grade,
    lowConfidenceItems
  );

  return {
    cornersDetected: true,
    corners: constellation.outerQuad,
    sbd,
    examCode,
    mcqAnswers,
    tfAnswers,
    shortAnswers,
    grade,
    lowConfidenceItems,
    annotatedDataUrl,
  };
}

/**
 * Warp source image into canonical sheet space, read every bubble density,
 * grade against keys, and produce an annotated visual confirmation image.
 */
export function scanSheetFromImageData(
  imageData: ImageData,
  contest: Contest,
  keys: AnswerKey[],
  settings: Pick<AppSettings, 'eraseMode'>,
  overrideCorners?: CornerQuad
): ScanResult {
  const { width, height, data } = imageData;
  let { binary, gray } = adaptiveThresholdImage(data, width, height, 0.80, 32);

  if (!overrideCorners && contest.formId === 'bgd_2025') {
    let blobs = extractSquareFiducials(binary, gray, width, height);
    let ministry = detectMinistryBgdConstellation(blobs, width, height);
    // Low-contrast / washed-out lighting fallback pass
    if (!ministry) {
      const retry = adaptiveThresholdImage(data, width, height, 0.86, 28);
      blobs = extractSquareFiducials(retry.binary, retry.gray, width, height);
      ministry = detectMinistryBgdConstellation(blobs, width, height);
      if (ministry) {
        binary = retry.binary;
        gray = retry.gray;
      }
    }
    if (ministry) {
      return scanMinistryBgdSheet(data, width, height, ministry, contest, keys, settings);
    }
  }

  let detected = overrideCorners || detectFiducialCorners(binary, width, height, gray);
  if (!detected && !overrideCorners) {
    const retry = adaptiveThresholdImage(data, width, height, 0.86, 28);
    detected = detectFiducialCorners(retry.binary, width, height, retry.gray);
  }
  const corners: CornerQuad = detected || {
    tl: { x: width * 0.05, y: height * 0.035 },
    tr: { x: width * 0.95, y: height * 0.035 },
    br: { x: width * 0.95, y: height * 0.965 },
    bl: { x: width * 0.05, y: height * 0.965 },
  };

  const dstPts = [
    FIDUCIAL_CENTERS.tl,
    FIDUCIAL_CENTERS.tr,
    FIDUCIAL_CENTERS.br,
    FIDUCIAL_CENTERS.bl,
  ];
  const srcPts = [corners.tl, corners.tr, corners.br, corners.bl];
  const rawWarpedData = warpRgbaRegion(
    data,
    width,
    height,
    CANONICAL_W,
    CANONICAL_H,
    dstPts,
    srcPts
  );
  const warpedData = normalizeIlluminationRgba(rawWarpedData, CANONICAL_W, CANONICAL_H);

  const warpedThresh = adaptiveThresholdImage(warpedData, CANONICAL_W, CANONICAL_H, 0.81, 28);
  const geom = buildSheetGeometry(contest);

  // Per-section local sub-block snap for curved/photocopied TNCraft sheets
  const sectionShifts = new Map<string, { dx: number; dy: number }>();
  for (const sec of ['sbd', 'examCode', 'mcq', 'tf', 'short'] as const) {
    const secBubbles = geom.bubbles.filter((b) => b.section === sec);
    if (secBubbles.length >= 8) {
      const avgR = secBubbles[0].r;
      const sh = snapBlockGridOffset(
        warpedThresh.gray,
        CANONICAL_W,
        CANONICAL_H,
        secBubbles,
        avgR,
        avgR,
        5
      );
      sectionShifts.set(sec, sh);
    }
  }

  const shiftedBubbles: BubbleCoord[] = geom.bubbles.map((b) => {
    const sh = sectionShifts.get(b.section) || { dx: 0, dy: 0 };
    return { ...b, cx: b.cx + sh.dx, cy: b.cy + sh.dy };
  });

  const fillScores = new Map<string, number>();
  for (const b of shiftedBubbles) {
    fillScores.set(
      b.id,
      measureCircleFill(warpedThresh, CANONICAL_W, CANONICAL_H, b.cx, b.cy, b.r * 0.76)
    );
  }

  // Sheet-wide calibration across all groups
  const allStdGroups: Array<Array<{ value: string; score: number }>> = [];
  for (let c = 0; c < contest.sbdDigits; c++) {
    allStdGroups.push(
      shiftedBubbles
        .filter((b) => b.section === 'sbd' && b.index === c)
        .map((b) => ({ value: b.value, score: fillScores.get(b.id) || 0 }))
    );
  }
  for (let c = 0; c < contest.examCodeDigits; c++) {
    allStdGroups.push(
      shiftedBubbles
        .filter((b) => b.section === 'examCode' && b.index === c)
        .map((b) => ({ value: b.value, score: fillScores.get(b.id) || 0 }))
    );
  }
  const mcqCount = contest.formId === 'bgd_2025' ? contest.part1Questions : contest.totalQuestions;
  for (let q = 0; q < mcqCount; q++) {
    allStdGroups.push(
      shiftedBubbles
        .filter((b) => b.section === 'mcq' && b.index === q)
        .map((b) => ({ value: b.value, score: fillScores.get(b.id) || 0 }))
    );
  }
  const cal = calibrateSheetBubbleThresholds(allStdGroups);
  const lowConfidenceItems: LowConfidenceItem[] = [];

  const pickFromGroup = (group: BubbleCoord[], label: string, section: LowConfidenceItem['section']) => {
    const res = pickMarkedChoice(
      group.map((b) => ({ value: b.value, score: fillScores.get(b.id) || 0 })),
      settings.eraseMode,
      cal.threshold,
      cal.allowFaintRescue
    );
    if (res.lowConfidence && res.value && !res.multi) {
      const hit = group.find((b) => b.value === res.value);
      lowConfidenceItems.push({
        section,
        label,
        reason: res.lowConfidence,
        cx: hit?.cx,
        cy: hit?.cy,
        r: hit?.r,
      });
    }
    return res;
  };

  let sbd = '';
  for (let c = 0; c < contest.sbdDigits; c++) {
    const group = shiftedBubbles.filter((b) => b.section === 'sbd' && b.index === c);
    const res = pickFromGroup(group, `SBD cột ${c + 1}`, 'sbd');
    sbd += res.multi ? '?' : res.value || '';
  }

  let examCode = '';
  for (let c = 0; c < contest.examCodeDigits; c++) {
    const group = shiftedBubbles.filter((b) => b.section === 'examCode' && b.index === c);
    const res = pickFromGroup(group, `Mã đề cột ${c + 1}`, 'examCode');
    examCode += res.multi ? '?' : res.value || '';
  }

  const mcqAnswers: MCQChoice[] = [];
  for (let q = 0; q < mcqCount; q++) {
    const group = shiftedBubbles.filter((b) => b.section === 'mcq' && b.index === q);
    const res = pickFromGroup(group, `Câu ${q + 1}`, 'mcq');
    mcqAnswers.push((res.value as MCQChoice) || '');
  }

  const tfAnswers: TFQuestionAnswer[] = [];
  if (contest.formId === 'bgd_2025' && contest.enablePart2) {
    const subKeys: Array<keyof TFQuestionAnswer> = ['a', 'b', 'c', 'd'];
    for (let q = 0; q < contest.part2Questions; q++) {
      const item: TFQuestionAnswer = { a: '', b: '', c: '', d: '' };
      for (let sIdx = 0; sIdx < 4; sIdx++) {
        const group = shiftedBubbles.filter(
          (b) => b.section === 'tf' && b.index === q && b.subIndex === sIdx
        );
        const res = pickFromGroup(group, `Phần II Câu ${q + 1}${subKeys[sIdx]}`, 'tf');
        item[subKeys[sIdx]] = (res.value as TFChoice) || '';
      }
      tfAnswers.push(item);
    }
  }

  const shortAnswers: string[] = [];
  if (contest.formId === 'bgd_2025' && contest.enablePart3) {
    for (let q = 0; q < contest.part3Questions; q++) {
      const colGroups: Array<Array<{ value: string; score: number }>> = [];
      for (let col = 0; col < 4; col++) {
        const group = shiftedBubbles.filter(
          (b) => b.section === 'short' && b.index === q && b.subIndex === col
        );
        colGroups.push(
          group.map((b) => ({ value: b.value, score: fillScores.get(b.id) || 0 }))
        );
      }
      const { cols, lowConfidenceCols } = resolvePart3QuestionColumns(
        colGroups,
        settings.eraseMode,
        cal
      );
      for (const lc of lowConfidenceCols) {
        const hit = shiftedBubbles.find(
          (b) =>
            b.section === 'short' &&
            b.index === q &&
            b.subIndex === lc.col &&
            b.value === cols[lc.col]
        );
        lowConfidenceItems.push({
          section: 'short',
          label: `Phần III Câu ${q + 1}`,
          reason: lc.reason,
          cx: hit?.cx,
          cy: hit?.cy,
          r: hit?.r,
        });
      }
      shortAnswers.push(cols.join(''));
    }
  }

  const grade = computePaperGrade(
    contest,
    keys,
    sbd,
    examCode,
    mcqAnswers,
    tfAnswers,
    shortAnswers,
    0
  );

  if (lowConfidenceItems.length > 0) {
    const uniqueLabels = [...new Set(lowConfidenceItems.map((x) => x.label))];
    const preview =
      uniqueLabels.slice(0, 4).join(', ') +
      (uniqueLabels.length > 4 ? ` (+${uniqueLabels.length - 4})` : '');
    grade.warnings.push({
      kind: 'low_confidence',
      message: `Borderline / faint or erased mark(s) — quick check: ${preview}`,
    });
  }

  const annotatedDataUrl = renderAnnotatedOverlay(
    warpedData,
    shiftedBubbles,
    keys,
    sbd,
    examCode,
    mcqAnswers,
    tfAnswers,
    shortAnswers,
    grade,
    lowConfidenceItems
  );

  return {
    cornersDetected: Boolean(detected),
    corners,
    sbd,
    examCode,
    mcqAnswers,
    tfAnswers,
    shortAnswers,
    grade,
    lowConfidenceItems,
    annotatedDataUrl,
  };
}

function renderAnnotatedOverlay(
  warpedRgba: Uint8ClampedArray,
  bubbles: BubbleCoord[],
  keys: AnswerKey[],
  sbd: string,
  examCode: string,
  mcqAnswers: MCQChoice[],
  tfAnswers: TFQuestionAnswer[],
  shortAnswers: string[],
  grade: GradeComputation,
  lowConfidenceItems: LowConfidenceItem[] = []
): string {
  if (typeof document === 'undefined') return '';
  const canvas = document.createElement('canvas');
  canvas.width = CANONICAL_W;
  canvas.height = CANONICAL_H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  const imgData = new ImageData(new Uint8ClampedArray(warpedRgba), CANONICAL_W, CANONICAL_H);
  ctx.putImageData(imgData, 0, 0);

  const { matchedKey } = matchAnswerKey(keys, examCode);

  for (const b of bubbles) {
    if (b.section === 'sbd' && sbd[b.index] === b.value) {
      drawRing(ctx, b.cx, b.cy, b.r + 2, '#0284c7', 2.5);
    } else if (b.section === 'examCode' && examCode[b.index] === b.value) {
      drawRing(ctx, b.cx, b.cy, b.r + 2, '#7c3aed', 2.5);
    } else if (b.section === 'mcq') {
      const sAns = mcqAnswers[b.index] || '';
      const kAns = matchedKey?.mcqAnswers[b.index] || '';
      if (sAns === b.value) {
        const color = !matchedKey || !kAns ? '#d97706' : sAns === kAns ? '#16a34a' : '#dc2626';
        drawRing(ctx, b.cx, b.cy, b.r + 2.5, color, 3);
      } else if (matchedKey && kAns === b.value && sAns !== kAns) {
        drawRing(ctx, b.cx, b.cy, b.r + 2.5, '#0ea5e9', 2.5, true);
      }
    } else if (b.section === 'tf') {
      const subKeys: Array<keyof TFQuestionAnswer> = ['a', 'b', 'c', 'd'];
      const sk = subKeys[b.subIndex ?? 0];
      const sAns = tfAnswers[b.index]?.[sk] || '';
      const kAns = matchedKey?.tfAnswers[b.index]?.[sk] || '';
      if (sAns === b.value) {
        const color = !matchedKey || !kAns ? '#d97706' : sAns === kAns ? '#16a34a' : '#dc2626';
        drawRing(ctx, b.cx, b.cy, b.r + 2.5, color, 3);
      } else if (matchedKey && kAns === b.value && sAns !== kAns) {
        drawRing(ctx, b.cx, b.cy, b.r + 2.5, '#0ea5e9', 2.2, true);
      }
    } else if (b.section === 'short') {
      const sRaw = shortAnswers[b.index] || '';
      const kRaw = matchedKey?.shortAnswers[b.index] || '';
      const hasKey = Boolean(matchedKey && kRaw);
      const isCorrect =
        Boolean(sRaw) &&
        hasKey &&
        normalizeNumericAnswer(sRaw) === normalizeNumericAnswer(kRaw);
      if (sRaw[b.subIndex ?? 0] === b.value) {
        const color = !hasKey ? '#d97706' : isCorrect ? '#16a34a' : '#dc2626';
        drawRing(ctx, b.cx, b.cy, b.r + 2, color, 2.6);
      }
    }
  }

  // Highlight borderline / low-confidence bubbles with an amber outer halo so teachers can spot-check fast
  for (const lc of lowConfidenceItems) {
    if (lc.cx !== undefined && lc.cy !== undefined) {
      drawRing(ctx, lc.cx, lc.cy, (lc.r || 8) + 6, '#f59e0b', 2.2, true);
    }
  }

  ctx.fillStyle = 'rgba(15, 118, 110, 0.92)';
  ctx.fillRect(60, 304, 480, 50);
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 21px system-ui, sans-serif';
  ctx.fillText(
    `ĐIỂM: ${grade.totalScore} / ${grade.maxPossibleScore}   •   SBD: ${sbd || '---'}   •   MĐ: ${examCode || '---'}`,
    76,
    336
  );

  const out = document.createElement('canvas');
  out.width = 650;
  out.height = 919;
  const octx = out.getContext('2d')!;
  octx.drawImage(canvas, 0, 0, out.width, out.height);
  return out.toDataURL('image/jpeg', 0.82);
}

function drawRing(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  color: string,
  lineWidth: number,
  dashed = false
) {
  ctx.save();
  ctx.beginPath();
  if (dashed) ctx.setLineDash([4, 3]);
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.stroke();
  ctx.restore();
}
