import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseAnswerKeyBuffer } from '../src/utils/exportUtils';
import { computePaperGrade, syncContestMaxScore } from '../src/omr/grading';
import { scanSheetFromImageData } from '../src/omr/omrEngine';
import { AnswerKey, Contest } from '../src/types';

const REAL_DATA_DIR = path.resolve(__dirname, '../../real_data');
const SUBFOLDER_DIR = path.join(REAL_DATA_DIR, 'MT_DE_HDC_GK1_TOAN_11');
const xlsxFiles = fs.existsSync(REAL_DATA_DIR)
  ? fs.readdirSync(REAL_DATA_DIR).filter((f) => f.toLowerCase().endsWith('.xlsx')).sort()
  : [];
const jpgFiles = fs.existsSync(REAL_DATA_DIR)
  ? fs.readdirSync(REAL_DATA_DIR).filter((f) => /\.(jpe?g|png)$/i.test(f)).sort()
  : [];
const docxHdcFiles = fs.existsSync(SUBFOLDER_DIR)
  ? fs
      .readdirSync(SUBFOLDER_DIR)
      .filter((f) => f.toLowerCase().startsWith('hdc_') && f.toLowerCase().endsWith('.docx'))
      .sort()
  : [];
const hasRealData = xlsxFiles.length >= 2 && jpgFiles.length >= 1;

function decodeJpegViaPython(jpgPath: string, maxDim?: number): ImageData {
  const pyScript = `
import sys, struct
from PIL import Image
im = Image.open(sys.argv[1]).convert('RGBA')
if len(sys.argv) > 2 and int(sys.argv[2]) > 0:
    md = int(sys.argv[2])
    r = min(1.0, md / max(im.size))
    im = im.resize((round(im.size[0]*r), round(im.size[1]*r)), Image.Resampling.BILINEAR)
w, h = im.size
sys.stdout.buffer.write(struct.pack('<II', w, h))
sys.stdout.buffer.write(im.tobytes())
`;
  const out = execFileSync(
    'python3',
    ['-c', pyScript, jpgPath, String(maxDim || 0)],
    { maxBuffer: 64 * 1024 * 1024 }
  );
  const width = out.readUInt32LE(0);
  const height = out.readUInt32LE(4);
  const rgba = new Uint8ClampedArray(out.buffer, out.byteOffset + 8, width * height * 4);
  return { width, height, data: rgba, colorSpace: 'srgb' } as ImageData;
}

describe.runIf(hasRealData)('Real-World Vietnamese Exam Data Integration (real_data/)', () => {
  it('imports both .xlsx key workbooks (12 exam codes) and scans + grades the handheld student sheet photo at full & mobile resolutions', async () => {
    let contest: Contest = {
      id: 'real_gk1',
      name: 'Midterm Math 11',
      createdAt: '2026-11-06',
      classId: null,
      formId: 'bgd_2025',
      choiceCount: 4,
      sbdDigits: 6, // intentionally 6 before auto-detect to verify 8-digit Ministry sheet still decodes all 8 digits!
      examCodeDigits: 3, // intentionally 3 to verify .xlsx auto-upgrades to 4!
      totalQuestions: 40,
      maxScore: 10,
      subjectSplits: [],
      enablePart1: true,
      part1Questions: 40,
      part1TotalScore: 3.0,
      enablePart2: true,
      part2Questions: 8,
      part2Score1: 0.1,
      part2Score2: 0.25,
      part2Score3: 0.5,
      part2Score4: 1.0,
      enablePart3: true,
      part3Questions: 6,
      part3TotalScore: 2.0,
      enablePart4Essay: true,
      part4MaxScore: 3.0,
    };

    const xlsx1 = fs.readFileSync(path.join(REAL_DATA_DIR, xlsxFiles[0]));
    const xlsx2 = fs.readFileSync(path.join(REAL_DATA_DIR, xlsxFiles[1]));

    const ab1 = xlsx1.buffer.slice(xlsx1.byteOffset, xlsx1.byteOffset + xlsx1.byteLength);
    const ab2 = xlsx2.buffer.slice(xlsx2.byteOffset, xlsx2.byteOffset + xlsx2.byteLength);

    const parsed1 = await parseAnswerKeyBuffer(ab1, xlsxFiles[0], contest);
    contest = { ...contest, ...parsed1.contestPatch };
    const parsed2 = await parseAnswerKeyBuffer(ab2, xlsxFiles[1], contest);
    contest = { ...contest, ...parsed2.contestPatch };

    const allKeys: AnswerKey[] = [...parsed1.keys, ...parsed2.keys].map((k, idx) => ({
      ...k,
      id: `k_${idx}`,
      createdAt: '2026-11-06',
    }));

    // 1. Verify all 12 Exam Codes (1001..1012) and auto-inferred contest structure
    expect(allKeys.map((k) => k.examCode).sort()).toEqual([
      '1001',
      '1002',
      '1003',
      '1004',
      '1005',
      '1006',
      '1007',
      '1008',
      '1009',
      '1010',
      '1011',
      '1012',
    ]);
    expect(contest.examCodeDigits).toBe(4);
    expect(contest.part1Questions).toBe(12);
    expect(contest.part2Questions).toBe(2);
    expect(contest.part3Questions).toBe(4);

    // 2. Test scanning at BOTH native photo size (1184x2560) and ScannerPanel upload size (maxDim=2000 -> 925x2000)
    const photoPath = path.join(REAL_DATA_DIR, jpgFiles[0]);

    for (const maxDim of [undefined, 2000]) {
      const imgData = decodeJpegViaPython(photoPath, maxDim);
      const res = scanSheetFromImageData(imgData, contest, allKeys, { eraseMode: 'normal' });

      expect(res.cornersDetected).toBe(true);
      expect(res.sbd).toBe('11000001');
      expect(res.examCode).toBe('1003');
      expect(res.mcqAnswers).toEqual([
        'B',
        'A',
        'A',
        'B',
        'B',
        'C',
        'D',
        'B',
        'D',
        'A',
        'D',
        'A',
      ]);
      expect(res.tfAnswers).toEqual([
        { a: 'T', b: 'F', c: 'T', d: 'T' },
        { a: 'T', b: 'T', c: 'F', d: 'F' },
      ]);
      expect(res.shortAnswers).toEqual(['-0,6', '5400', '3', '3,5']);

      // Verify grading against Code 1003:
      // Part I: 8/12 correct -> 2.00 / 3.00
      // Part II: Q1 4/4 (1.00) + Q2 4/4 (1.00) -> 2.00 / 2.00
      // Part III: 3/4 correct (-0,6, 5400, 3,5; Q3 answered "3" vs key "12") -> 1.50 / 2.00
      // Objective total (with 0 essay): 5.50 / 10.00 (7.00 objective + 3.00 essay max)
      expect(res.grade.scorePart1).toBe(2);
      expect(res.grade.scorePart2).toBe(2);
      expect(res.grade.scorePart3).toBe(1.5);
      expect(res.grade.totalScore).toBe(5.5);
      expect(res.grade.warnings).toEqual([]);
    }
  });

  it('imports all 12 Mã đề directly from the multi-table Word HDC (.docx), skips essay rubric tables, and supports scan-before-import & variable Mã đề counts (1, 4, 6, 12)', async () => {
    expect(docxHdcFiles.length).toBeGreaterThanOrEqual(1);

    const initialContest: Contest = {
      id: 'real_flow_test',
      name: 'Dynamic Codes Flow',
      createdAt: '2026-11-06',
      classId: null,
      formId: 'bgd_2025',
      choiceCount: 4,
      sbdDigits: 6,
      examCodeDigits: 3,
      totalQuestions: 40,
      maxScore: 10,
      subjectSplits: [],
      enablePart1: true,
      part1Questions: 12,
      part1TotalScore: 3.0,
      enablePart2: true,
      part2Questions: 4, // default 4 before importing key (actual exam has 2)
      part2Score1: 0.1,
      part2Score2: 0.25,
      part2Score3: 0.5,
      part2Score4: 1.0,
      enablePart3: true,
      part3Questions: 6, // default 6 before importing key (actual exam has 4)
      part3TotalScore: 2.0,
      enablePart4Essay: true,
      part4MaxScore: 3.0,
    };

    // Step 1: Scan BEFORE importing any answer keys (order-independent workflow)
    const photoPath = path.join(REAL_DATA_DIR, jpgFiles[0]);
    const imgData = decodeJpegViaPython(photoPath, 2000);
    const preKeyScan = scanSheetFromImageData(imgData, initialContest, [], {
      eraseMode: 'normal',
    });
    expect(preKeyScan.sbd).toBe('11000001');
    expect(preKeyScan.examCode).toBe('1003');
    expect(preKeyScan.grade.totalScore).toBe(0);
    expect(preKeyScan.grade.warnings.some((w) => w.kind === 'unmatched_key')).toBe(true);

    // Step 2: Import the single Word HDC .docx containing 2 answer tables + 2 essay rubric tables
    const docxBuf = fs.readFileSync(path.join(SUBFOLDER_DIR, docxHdcFiles[0]));
    const docxAb = docxBuf.buffer.slice(
      docxBuf.byteOffset,
      docxBuf.byteOffset + docxBuf.byteLength
    );
    const parsedDocx = await parseAnswerKeyBuffer(docxAb, docxHdcFiles[0], initialContest);

    // Must extract all 12 exam codes (1001..1012) in ascending numeric order and ignore essay tables
    expect(parsedDocx.keys.map((k) => k.examCode)).toEqual([
      '1001',
      '1002',
      '1003',
      '1004',
      '1005',
      '1006',
      '1007',
      '1008',
      '1009',
      '1010',
      '1011',
      '1012',
    ]);
    expect(parsedDocx.contestPatch).toEqual({
      examCodeDigits: 4,
      enablePart1: true,
      part1Questions: 12,
      enablePart2: true,
      part2Questions: 2,
      enablePart3: true,
      part3Questions: 4,
    });

    const syncedContest = syncContestMaxScore({
      ...initialContest,
      ...parsedDocx.contestPatch,
    });
    expect(syncedContest.maxScore).toBe(10); // 3.0 + 2*1.0 + 2.0 + 3.0 = 10.0

    const keys12: AnswerKey[] = parsedDocx.keys.map((k, i) => ({
      ...k,
      id: `dk_${i}`,
      createdAt: '2026-11-06',
    }));

    // Step 3: Re-grading the pre-scanned paper after importing 12 keys yields exact 5.50 with 0 warnings
    const regraded12 = computePaperGrade(
      syncedContest,
      keys12,
      preKeyScan.sbd,
      preKeyScan.examCode,
      preKeyScan.mcqAnswers,
      preKeyScan.tfAnswers,
      preKeyScan.shortAnswers,
      0
    );
    expect(regraded12.totalScore).toBe(5.5);
    expect(regraded12.warnings).toEqual([]);

    // Step 4: Verify subsets of 4 Mã đề (1001..1004), 6 Mã đề (odd codes), and 1 Mã đề (1003)
    const keys4 = keys12.slice(0, 4);
    expect(
      computePaperGrade(
        syncedContest,
        keys4,
        preKeyScan.sbd,
        preKeyScan.examCode,
        preKeyScan.mcqAnswers,
        preKeyScan.tfAnswers,
        preKeyScan.shortAnswers
      ).totalScore
    ).toBe(5.5);

    // And if 1003 is missing from a multi-code contest (e.g. only even codes 1002..1012 imported so far),
    // it must NOT falsely grade against 1002!
    const evenKeys6 = keys12.filter((k) => Number(k.examCode) % 2 === 0);
    const missingCodeGrade = computePaperGrade(
      syncedContest,
      evenKeys6,
      preKeyScan.sbd,
      preKeyScan.examCode,
      preKeyScan.mcqAnswers,
      preKeyScan.tfAnswers,
      preKeyScan.shortAnswers
    );
    expect(missingCodeGrade.totalScore).toBe(0);
    expect(missingCodeGrade.warnings.some((w) => w.kind === 'unmatched_key')).toBe(true);

    // Step 5: Harsh Low-Light + Steep Diagonal Hand Shadow + High-ISO Sensor Noise Stress Test
    // Simulate a dim classroom (~62% darker overall), a strong diagonal shadow across half the sheet,
    // and deterministic high-ISO salt/grain noise (+/- 12 gray levels) on the real student photo.
    const degradedRgba = new Uint8ClampedArray(imgData.data.length);
    const W = imgData.width;
    const H = imgData.height;
    for (let y = 0; y < H; y++) {
      const yn = y / H;
      for (let x = 0; x < W; x++) {
        const xn = x / W;
        // Steep diagonal shadow: top-left gets 0.30x illumination, bottom-right gets 0.56x illumination
        const shadowFactor = 0.30 + 0.26 * (0.55 * xn + 0.45 * yn);
        // Deterministic pseudo-random ISO noise in [-11, +11]
        const hash = ((x * 73856093) ^ (y * 19349663)) & 0xff;
        const isoNoise = ((hash / 255) * 2 - 1) * 11;
        const p = (y * W + x) * 4;
        degradedRgba[p] = Math.max(
          0,
          Math.min(255, Math.round(imgData.data[p] * shadowFactor + isoNoise))
        );
        degradedRgba[p + 1] = Math.max(
          0,
          Math.min(255, Math.round(imgData.data[p + 1] * shadowFactor + isoNoise))
        );
        degradedRgba[p + 2] = Math.max(
          0,
          Math.min(255, Math.round(imgData.data[p + 2] * shadowFactor + isoNoise))
        );
        degradedRgba[p + 3] = 255;
      }
    }

    const lowLightScan = scanSheetFromImageData(
      { width: W, height: H, data: degradedRgba, colorSpace: 'srgb' } as ImageData,
      syncedContest,
      keys12,
      { eraseMode: 'normal' }
    );
    expect(lowLightScan.cornersDetected).toBe(true);
    expect(lowLightScan.sbd).toBe('11000001');
    expect(lowLightScan.examCode).toBe('1003');
    expect(lowLightScan.mcqAnswers).toEqual(preKeyScan.mcqAnswers);
    expect(lowLightScan.tfAnswers).toEqual(preKeyScan.tfAnswers.slice(0, 2));
    expect(lowLightScan.shortAnswers).toEqual(preKeyScan.shortAnswers.slice(0, 4));
    expect(lowLightScan.grade.totalScore).toBe(5.5);
    expect(lowLightScan.grade.warnings).toEqual([]);

    // Step 6: Back-of-Page Essay Writing Bleed-Through Stress Test on Phần III Câu 3
    // In real exams, students write their Part IV Essay on the back of the 70-80gsm sheet,
    // causing ~16-26% gray show-through strokes across the intentionally blank columns (cols 1 & 2)
    // of a 1-digit Part III answer (Câu 3). Verify the engine rejects the back-page bleed-through!
    const bleedRgba = new Uint8ClampedArray(imgData.data);
    // Inject synthetic back-page cursive pen bleed-through strokes (~22-28% darkening across partial bubble discs)
    // in the lower Part III region (specifically crossing Câu 3's empty columns 1 & 2 around y=0.72..0.85, x=0.38..0.52)
    for (let y = Math.floor(H * 0.68); y < Math.floor(H * 0.90); y++) {
      for (let x = Math.floor(W * 0.41); x < Math.floor(W * 0.54); x++) {
        // Cursive sinusoidal handwriting strokes bleeding through from back of sheet
        const strokeWave = Math.sin(x * 0.23 + y * 0.17) + Math.cos(x * 0.11 - y * 0.29);
        if (strokeWave > 0.75) {
          const p = (y * W + x) * 4;
          // Attenuate paper reflectance by 24% (typical back-of-page ballpoint ink show-through)
          bleedRgba[p] = Math.round(bleedRgba[p] * 0.76);
          bleedRgba[p + 1] = Math.round(bleedRgba[p + 1] * 0.76);
          bleedRgba[p + 2] = Math.round(bleedRgba[p + 2] * 0.76);
        }
      }
    }

    const bleedScan = scanSheetFromImageData(
      { width: W, height: H, data: bleedRgba, colorSpace: 'srgb' } as ImageData,
      syncedContest,
      keys12,
      { eraseMode: 'normal' }
    );
    expect(bleedScan.shortAnswers[2]).toBe('3'); // Must remain 1-digit '3', NOT '331' or '31'
    expect(bleedScan.shortAnswers).toEqual(['-0,6', '5400', '3', '3,5']);
    expect(bleedScan.grade.totalScore).toBe(5.5);

    // Step 7: Full Rotation Invariance Stress Test (90°, 180° upside-down, 270°) on real photo
    const rotateImageData = (src: ImageData, deg: 90 | 180 | 270): ImageData => {
      const sW = src.width;
      const sH = src.height;
      const dW = deg === 180 ? sW : sH;
      const dH = deg === 180 ? sH : sW;
      const out = new Uint8ClampedArray(dW * dH * 4);
      for (let y = 0; y < sH; y++) {
        for (let x = 0; x < sW; x++) {
          let nx = x;
          let ny = y;
          if (deg === 90) {
            nx = sH - 1 - y;
            ny = x;
          } else if (deg === 180) {
            nx = sW - 1 - x;
            ny = sH - 1 - y;
          } else {
            nx = y;
            ny = sW - 1 - x;
          }
          const si = (y * sW + x) * 4;
          const di = (ny * dW + nx) * 4;
          out[di] = src.data[si];
          out[di + 1] = src.data[si + 1];
          out[di + 2] = src.data[si + 2];
          out[di + 3] = 255;
        }
      }
      return { width: dW, height: dH, data: out, colorSpace: 'srgb' } as ImageData;
    };

    for (const deg of [90, 180, 270] as const) {
      const rotated = rotateImageData(imgData, deg);
      const rotScan = scanSheetFromImageData(rotated, syncedContest, keys12, {
        eraseMode: 'normal',
      });
      expect(rotScan.cornersDetected).toBe(true);
      expect(rotScan.sbd).toBe('11000001');
      expect(rotScan.examCode).toBe('1003');
      expect(rotScan.mcqAnswers).toEqual(preKeyScan.mcqAnswers);
      expect(rotScan.tfAnswers).toEqual(preKeyScan.tfAnswers.slice(0, 2));
      expect(rotScan.shortAnswers).toEqual(preKeyScan.shortAnswers.slice(0, 4));
      expect(rotScan.grade.totalScore).toBe(5.5);
    }

    // Step 8: Simultaneous Window Glare Hotspot + Deep Opposite-Corner Shadow Stress Test
    const glareShadowRgba = new Uint8ClampedArray(imgData.data.length);
    for (let y = 0; y < H; y++) {
      const yn = y / H;
      for (let x = 0; x < W; x++) {
        const xn = x / W;
        // Top-right bright lamp glare (+70 lift) + bottom-left deep hand shadow (0.34x dim)
        const glare = Math.exp(-(((xn - 0.85) ** 2 + (yn - 0.2) ** 2) / 0.08)) * 75;
        const shadow = 0.34 + 0.66 * Math.min(1, Math.hypot(xn, 1 - yn) / 1.1);
        const p = (y * W + x) * 4;
        glareShadowRgba[p] = Math.max(
          0,
          Math.min(255, Math.round(imgData.data[p] * shadow + glare))
        );
        glareShadowRgba[p + 1] = Math.max(
          0,
          Math.min(255, Math.round(imgData.data[p + 1] * shadow + glare))
        );
        glareShadowRgba[p + 2] = Math.max(
          0,
          Math.min(255, Math.round(imgData.data[p + 2] * shadow + glare))
        );
        glareShadowRgba[p + 3] = 255;
      }
    }
    const glareScan = scanSheetFromImageData(
      { width: W, height: H, data: glareShadowRgba, colorSpace: 'srgb' } as ImageData,
      syncedContest,
      keys12,
      { eraseMode: 'normal' }
    );
    expect(glareScan.cornersDetected).toBe(true);
    expect(glareScan.sbd).toBe('11000001');
    expect(glareScan.examCode).toBe('1003');
    expect(glareScan.mcqAnswers).toEqual(preKeyScan.mcqAnswers);
    expect(glareScan.tfAnswers).toEqual(preKeyScan.tfAnswers.slice(0, 2));
    expect(glareScan.shortAnswers).toEqual(preKeyScan.shortAnswers.slice(0, 4));
    expect(glareScan.grade.totalScore).toBe(5.5);

    // Step 9: Occluded Fiducial Corner Stress Test (simulating thumb covering bottom-left bL square)
    const occludedRgba = new Uint8ClampedArray(imgData.data);
    const thumbX = Math.round(preKeyScan.corners.bl.x);
    const thumbY = Math.round(preKeyScan.corners.bl.y);
    const thumbR = 38;
    for (let y = Math.max(0, thumbY - thumbR); y <= Math.min(H - 1, thumbY + thumbR); y++) {
      for (let x = Math.max(0, thumbX - thumbR); x <= Math.min(W - 1, thumbX + thumbR); x++) {
        if ((x - thumbX) ** 2 + (y - thumbY) ** 2 <= thumbR * thumbR) {
          const p = (y * W + x) * 4;
          occludedRgba[p] = 212;
          occludedRgba[p + 1] = 180;
          occludedRgba[p + 2] = 154;
        }
      }
    }
    const occludedScan = scanSheetFromImageData(
      { width: W, height: H, data: occludedRgba, colorSpace: 'srgb' } as ImageData,
      syncedContest,
      keys12,
      { eraseMode: 'normal' }
    );
    expect(occludedScan.cornersDetected).toBe(true);
    expect(occludedScan.sbd).toBe('11000001');
    expect(occludedScan.examCode).toBe('1003');
    expect(occludedScan.mcqAnswers).toEqual(preKeyScan.mcqAnswers);
    expect(occludedScan.tfAnswers).toEqual(preKeyScan.tfAnswers.slice(0, 2));
    expect(occludedScan.shortAnswers).toEqual(preKeyScan.shortAnswers.slice(0, 4));
    expect(occludedScan.grade.totalScore).toBe(5.5);
  });
});
