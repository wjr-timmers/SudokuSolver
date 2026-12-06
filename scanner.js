// Sudoku Scanner - finds a sudoku grid in a photo and reads its digits.
//
// Pipeline (all in the browser, no server):
//   1. grayscale + adaptive threshold
//   2. largest connected blob of "ink" = the grid lines; its 4 extreme points = corners
//   3. perspective-warp the grid to a flat square
//   4. per cell: find a centred blob big enough to be a digit, otherwise empty
//   5. separate printed digits from pen digits: printed ones all share the same size,
//      stroke width and ink colour, so they form the tightest group; the rest is ignored
//   6. read each printed digit with Tesseract.js (loaded lazily from a CDN on first scan)
//
// The image-processing core is plain JS on typed arrays, so it can also run in Node
// for testing. Only scanImageFile() and the Tesseract loader need a browser.

const SudokuScanner = (() => {
    const TESSERACT_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@7.0.0/dist/tesseract.min.js';
    const MAX_DIM = 1200;      // downscale photos so processing stays fast
    const CELL = 50;           // pixels per cell in the warped grid
    const SIZE = CELL * 9;     // warped grid is SIZE x SIZE
    const GLYPH_H = 40;        // digit height in the image handed to Tesseract
    const GLYPH_PAD = 20;

    // ── Basic image ops ─────────────────────────────────────────────

    function toGray(rgba, w, h) {
        const gray = new Uint8ClampedArray(w * h);
        for (let i = 0, j = 0; i < gray.length; i++, j += 4) {
            gray[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
        }
        return gray;
    }

    // Pixel is ink (1) when darker than its neighbourhood mean by more than c.
    function adaptiveThreshold(gray, w, h, block, c) {
        const iw = w + 1;
        const integral = new Float64Array(iw * (h + 1));
        for (let y = 0; y < h; y++) {
            let rowSum = 0;
            for (let x = 0; x < w; x++) {
                rowSum += gray[y * w + x];
                integral[(y + 1) * iw + x + 1] = integral[y * iw + x + 1] + rowSum;
            }
        }
        const r = block >> 1;
        const out = new Uint8Array(w * h);
        for (let y = 0; y < h; y++) {
            const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
            for (let x = 0; x < w; x++) {
                const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
                const sum = integral[y1 * iw + x1] - integral[y0 * iw + x1]
                          - integral[y1 * iw + x0] + integral[y0 * iw + x0];
                const mean = sum / ((x1 - x0) * (y1 - y0));
                out[y * w + x] = gray[y * w + x] < mean - c ? 1 : 0;
            }
        }
        return out;
    }

    // 8-connected components. Returns labels (0 = background) and per-component stats.
    function connectedComponents(bin, w, h) {
        const labels = new Int32Array(w * h);
        const stack = new Int32Array(w * h);
        const comps = [null];
        let next = 1;
        for (let start = 0; start < bin.length; start++) {
            if (!bin[start] || labels[start]) continue;
            const comp = { label: next, count: 0, minX: w, minY: h, maxX: 0, maxY: 0 };
            let sp = 0;
            stack[sp++] = start;
            labels[start] = next;
            while (sp) {
                const p = stack[--sp];
                const x = p % w, y = (p - x) / w;
                comp.count++;
                if (x < comp.minX) comp.minX = x;
                if (x > comp.maxX) comp.maxX = x;
                if (y < comp.minY) comp.minY = y;
                if (y > comp.maxY) comp.maxY = y;
                for (let dy = -1; dy <= 1; dy++) {
                    const ny = y + dy;
                    if (ny < 0 || ny >= h) continue;
                    for (let dx = -1; dx <= 1; dx++) {
                        const nx = x + dx;
                        if (nx < 0 || nx >= w) continue;
                        const q = ny * w + nx;
                        if (bin[q] && !labels[q]) {
                            labels[q] = next;
                            stack[sp++] = q;
                        }
                    }
                }
            }
            comps.push(comp);
            next++;
        }
        return { labels, comps };
    }

    // ── Grid detection ──────────────────────────────────────────────

    function findGridCorners(bin, w, h) {
        const { labels, comps } = connectedComponents(bin, w, h);
        const minSide = Math.min(w, h) * 0.2;
        let best = null, bestArea = 0;
        for (let i = 1; i < comps.length; i++) {
            const c = comps[i];
            const bw = c.maxX - c.minX + 1, bh = c.maxY - c.minY + 1;
            if (bw < minSide || bh < minSide) continue;
            if (bw / bh > 2 || bh / bw > 2) continue;
            // grid lines are a sparse blob; a solid dark patch is not a grid
            if (c.count > bw * bh * 0.6) continue;
            if (bw * bh > bestArea) { bestArea = bw * bh; best = c; }
        }
        if (!best) return null;

        // Extreme points along the diagonals give the outer corners of the border.
        let tl, tr, br, bl;
        let sMin = Infinity, sMax = -Infinity, dMin = Infinity, dMax = -Infinity;
        for (let y = best.minY; y <= best.maxY; y++) {
            for (let x = best.minX; x <= best.maxX; x++) {
                if (labels[y * w + x] !== best.label) continue;
                const s = x + y, d = x - y;
                if (s < sMin) { sMin = s; tl = [x, y]; }
                if (s > sMax) { sMax = s; br = [x, y]; }
                if (d > dMax) { dMax = d; tr = [x, y]; }
                if (d < dMin) { dMin = d; bl = [x, y]; }
            }
        }
        return [tl, tr, br, bl];
    }

    // Homography H mapping src[i] -> dst[i] (4 point pairs), as a 9-element array.
    function homography(src, dst) {
        const A = [];
        for (let i = 0; i < 4; i++) {
            const [x, y] = src[i], [u, v] = dst[i];
            A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
            A.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
        }
        // Gaussian elimination with partial pivoting on the 8x9 augmented matrix
        for (let col = 0; col < 8; col++) {
            let piv = col;
            for (let r = col + 1; r < 8; r++) {
                if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
            }
            [A[col], A[piv]] = [A[piv], A[col]];
            for (let r = 0; r < 8; r++) {
                if (r === col) continue;
                const f = A[r][col] / A[col][col];
                for (let k = col; k < 9; k++) A[r][k] -= f * A[col][k];
            }
        }
        const hv = A.map((row, i) => row[8] / row[i]);
        return [...hv, 1];
    }

    // Warp the grid quad (corners in source image) to a SIZE x SIZE square,
    // for each of the given channels (gray, r, g, b...).
    function warpGrid(channels, w, h, corners) {
        const square = [[0, 0], [SIZE, 0], [SIZE, SIZE], [0, SIZE]];
        const H = homography(square, corners); // square -> photo (inverse mapping)
        const outs = channels.map(() => new Uint8ClampedArray(SIZE * SIZE));
        for (let v = 0; v < SIZE; v++) {
            for (let u = 0; u < SIZE; u++) {
                const cu = u + 0.5, cv = v + 0.5;
                const z = H[6] * cu + H[7] * cv + H[8];
                const x = (H[0] * cu + H[1] * cv + H[2]) / z - 0.5;
                const y = (H[3] * cu + H[4] * cv + H[5]) / z - 0.5;
                const x0 = Math.max(0, Math.min(w - 2, Math.floor(x)));
                const y0 = Math.max(0, Math.min(h - 2, Math.floor(y)));
                const fx = Math.max(0, Math.min(1, x - x0)), fy = Math.max(0, Math.min(1, y - y0));
                const i = y0 * w + x0;
                const a = (1 - fx) * (1 - fy), b = fx * (1 - fy), c = (1 - fx) * fy, d = fx * fy;
                for (let k = 0; k < channels.length; k++) {
                    const ch = channels[k];
                    outs[k][v * SIZE + u] = ch[i] * a + ch[i + 1] * b + ch[i + w] * c + ch[i + w + 1] * d;
                }
            }
        }
        return outs;
    }

    // ── Cell extraction ─────────────────────────────────────────────

    // Returns 81 entries: null for empty cells, otherwise a black-on-white glyph image
    // { width, height, data: Uint8ClampedArray (gray), features } ready for OCR.
    function extractCells(warped, rgb) {
        const bin = adaptiveThreshold(warped, SIZE, SIZE, 31, 12);
        const margin = 4;
        const inner = CELL - 2 * margin;
        const cells = [];
        for (let idx = 0; idx < 81; idx++) {
            const r = Math.floor(idx / 9), c = idx % 9;
            const ox = c * CELL + margin, oy = r * CELL + margin;
            const sub = new Uint8Array(inner * inner);
            for (let y = 0; y < inner; y++) {
                for (let x = 0; x < inner; x++) {
                    sub[y * inner + x] = bin[(oy + y) * SIZE + ox + x];
                }
            }
            const { labels, comps } = connectedComponents(sub, inner, inner);
            let best = null;
            for (let i = 1; i < comps.length; i++) {
                const k = comps[i];
                const bw = k.maxX - k.minX + 1, bh = k.maxY - k.minY + 1;
                const cx = (k.minX + k.maxX) / 2 - inner / 2;
                const cy = (k.minY + k.maxY) / 2 - inner / 2;
                if (bh < CELL * 0.3 || bh > inner * 0.95) continue;   // too small/large
                if (bw > inner * 0.85) continue;                      // grid-line remnant
                if (Math.abs(cx) > CELL * 0.2 || Math.abs(cy) > CELL * 0.2) continue; // off-centre
                if (k.count < 15) continue;
                if (!best || k.count > best.count) best = k;
            }
            if (!best) { cells.push(null); continue; }
            const glyph = renderGlyph(labels, inner, best);
            glyph.features = glyphFeatures(labels, sub, inner, best, ox, oy, rgb);
            cells.push(glyph);
        }
        return cells;
    }

    // Measurements that are the same for every printed digit but vary for handwriting.
    function glyphFeatures(labels, sub, inner, comp, ox, oy, [R, G, B]) {
        let perimeter = 0;
        const ink = [0, 0, 0], paper = [0, 0, 0];
        let paperN = 0;
        for (let y = 0; y < inner; y++) {
            for (let x = 0; x < inner; x++) {
                const p = y * inner + x, q = (oy + y) * SIZE + ox + x;
                if (labels[p] === comp.label) {
                    ink[0] += R[q]; ink[1] += G[q]; ink[2] += B[q];
                    const edge = x === 0 || y === 0 || x === inner - 1 || y === inner - 1 ||
                        labels[p - 1] !== comp.label || labels[p + 1] !== comp.label ||
                        labels[p - inner] !== comp.label || labels[p + inner] !== comp.label;
                    if (edge) perimeter++;
                } else if (!sub[p]) {
                    paper[0] += R[q]; paper[1] += G[q]; paper[2] += B[q];
                    paperN++;
                }
            }
        }
        for (let k = 0; k < 3; k++) { ink[k] /= comp.count; paper[k] /= Math.max(1, paperN); }
        const inkSum = ink[0] + ink[1] + ink[2] + 1, paperSum = paper[0] + paper[1] + paper[2] + 1;
        const contrast = Math.max(0.05, 1 - inkSum / paperSum);       // how dark the ink is
        // Ink colour relative to the paper, per unit of darkness: lighter strokes of the
        // same ink shift colour less, but in the same direction.
        return {
            height: (comp.maxY - comp.minY + 1) / CELL,
            stroke: (2 * comp.count) / Math.max(1, perimeter),        // approx. line thickness
            red: (ink[0] / inkSum - paper[0] / paperSum) / contrast,
            blue: (ink[2] / inkSum - paper[2] / paperSum) / contrast,
            contrast,
        };
    }

    // How far apart two glyphs are, in units of "normal variation between printed digits".
    const TOLERANCE = { height: 0.12, stroke: 0.3, red: 0.08, blue: 0.08, contrast: 0.18 };
    function featureDistance(a, b) {
        return Math.max(
            Math.abs(Math.log(a.height / b.height)) / TOLERANCE.height,
            Math.abs(Math.log(a.stroke / b.stroke)) / TOLERANCE.stroke,
            Math.abs(a.red - b.red) / TOLERANCE.red,
            Math.abs(a.blue - b.blue) / TOLERANCE.blue,
            Math.abs(a.contrast - b.contrast) / TOLERANCE.contrast
        );
    }

    // Printed digits are typeset identically, so they form the tightest group of glyphs:
    // look for the largest group within half the tolerance (handwriting, even when there
    // is more of it, falls apart at that scale), then accept everything within the full
    // tolerance of that group's median. Sets glyph.printed on every found glyph.
    function classifyPrinted(cells) {
        const glyphs = cells.filter(Boolean);
        if (glyphs.length < 6) { glyphs.forEach(g => (g.printed = true)); return; }
        let bestGroup = [];
        for (const g of glyphs) {
            const group = glyphs.filter(o => featureDistance(g.features, o.features) <= 0.5);
            if (group.length > bestGroup.length) bestGroup = group;
        }
        // Typical printed digit = per-feature median of that group
        const median = key => {
            const v = bestGroup.map(g => g.features[key]).sort((a, b) => a - b);
            return v[v.length >> 1];
        };
        const center = {};
        for (const key of Object.keys(TOLERANCE)) center[key] = median(key);
        glyphs.forEach(g => {
            g.distance = featureDistance(g.features, center);
            g.printed = g.distance <= 1;
        });
    }

    // Upscale one component's mask into a padded, black-on-white glyph image.
    function renderGlyph(labels, stride, comp) {
        const bw = comp.maxX - comp.minX + 1, bh = comp.maxY - comp.minY + 1;
        const scale = GLYPH_H / bh;
        const gw = Math.max(1, Math.round(bw * scale));
        const W = gw + 2 * GLYPH_PAD, H = GLYPH_H + 2 * GLYPH_PAD;
        const data = new Uint8ClampedArray(W * H).fill(255);
        const at = (x, y) => {
            if (x < 0 || y < 0 || x >= bw || y >= bh) return 0;
            return labels[(comp.minY + y) * stride + comp.minX + x] === comp.label ? 1 : 0;
        };
        for (let y = 0; y < GLYPH_H; y++) {
            for (let x = 0; x < gw; x++) {
                // bilinear sample of the mask, then threshold -> smooth edges
                const sx = (x + 0.5) / scale - 0.5, sy = (y + 0.5) / scale - 0.5;
                const x0 = Math.floor(sx), y0 = Math.floor(sy);
                const fx = sx - x0, fy = sy - y0;
                const m = at(x0, y0) * (1 - fx) * (1 - fy) + at(x0 + 1, y0) * fx * (1 - fy) +
                          at(x0, y0 + 1) * (1 - fx) * fy + at(x0 + 1, y0 + 1) * fx * fy;
                if (m >= 0.5) data[(y + GLYPH_PAD) * W + x + GLYPH_PAD] = 0;
            }
        }
        return { width: W, height: H, data };
    }

    // Full image-processing step: RGBA image in, corners + warped grid + glyphs out.
    // Each glyph has .printed set; pen digits are kept (for display) but not printed.
    function processImage(rgba, w, h) {
        const gray = toGray(rgba, w, h);
        const block = Math.max(11, Math.round(Math.min(w, h) / 25) | 1);
        const bin = adaptiveThreshold(gray, w, h, block, 7);
        const corners = findGridCorners(bin, w, h);
        if (!corners) return null;
        const rgb = [0, 1, 2].map(k => {
            const ch = new Uint8ClampedArray(w * h);
            for (let i = 0; i < ch.length; i++) ch[i] = rgba[i * 4 + k];
            return ch;
        });
        const [warped, ...warpedRgb] = warpGrid([gray, ...rgb], w, h, corners);
        const cells = extractCells(warped, warpedRgb);
        classifyPrinted(cells);
        return { corners, warped, cells };
    }

    // ── OCR ─────────────────────────────────────────────────────────

    // Read every non-empty glyph. `toImage` converts a glyph to something Tesseract
    // accepts (a canvas in the browser, a PNG buffer in Node).
    // Tesseract's single-character mode (10) occasionally returns nothing for a clean
    // glyph; single-word (8) and raw-line (13) modes catch those. Cells that come back
    // empty or unsure get another pass in the next mode, keeping the most confident read.
    const PSM_PASSES = ['10', '8', '13'];
    const CONFIDENT = 75;

    async function recognizeCells(worker, cells, toImage, onProgress) {
        const digits = new Array(81).fill(0);
        const confidence = new Array(81).fill(0);
        const images = cells.map(g => (g ? toImage(g) : null));
        const all = cells.map((g, i) => (g ? i : -1)).filter(i => i >= 0);
        let todo = all;
        for (const psm of PSM_PASSES) {
            if (!todo.length) break;
            await worker.setParameters({ tessedit_pageseg_mode: psm });
            let done = 0;
            for (const i of todo) {
                const { data } = await worker.recognize(images[i]);
                const m = (data.text || '').match(/[1-9]/);
                if (m && data.confidence > confidence[i]) {
                    digits[i] = Number(m[0]);
                    confidence[i] = data.confidence;
                }
                if (onProgress) onProgress(++done, todo.length, psm !== PSM_PASSES[0]);
            }
            todo = todo.filter(i => confidence[i] < CONFIDENT);
        }
        return { digits, confidence, found: all.length };
    }

    // Classify, OCR the printed digits, and drop borderline glyphs that OCR is also unsure
    // about: printed digits read with high confidence, neat handwriting that slipped past
    // the classifier usually does not.
    async function readDigits(worker, cells, toImage, onProgress) {
        const printed = cells.map(g => (g && g.printed ? g : null));
        const ocr = await recognizeCells(worker, printed, toImage, onProgress);
        const handwritten = [];
        cells.forEach((g, i) => {
            if (!g) return;
            const outlier = g.distance > 0.5 && ocr.confidence[i] < CONFIDENT;
            if (!g.printed || outlier) {
                handwritten.push(i);
                ocr.digits[i] = 0;
                ocr.confidence[i] = 0;
            }
        });
        return { ...ocr, found: cells.filter(Boolean).length - handwritten.length, handwritten };
    }

    async function configureWorker(worker) {
        await worker.setParameters({ tessedit_char_whitelist: '123456789' });
        return worker;
    }

    // ── Browser entry points ────────────────────────────────────────

    let workerPromise = null;

    function loadScript(src) {
        return new Promise((resolve, reject) => {
            const s = document.createElement('script');
            s.src = src;
            s.onload = resolve;
            s.onerror = () => reject(new Error('Could not load ' + src));
            document.head.appendChild(s);
        });
    }

    function getWorker() {
        if (!workerPromise) {
            workerPromise = (async () => {
                if (typeof Tesseract === 'undefined') await loadScript(TESSERACT_URL);
                return configureWorker(await Tesseract.createWorker('eng'));
            })();
            workerPromise.catch(() => { workerPromise = null; });
        }
        return workerPromise;
    }

    function grayToCanvas(gray, w, h) {
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        const img = ctx.createImageData(w, h);
        for (let i = 0, j = 0; i < gray.length; i++, j += 4) {
            img.data[j] = img.data[j + 1] = img.data[j + 2] = gray[i];
            img.data[j + 3] = 255;
        }
        ctx.putImageData(img, 0, 0);
        return canvas;
    }

    // Scan an image File/Blob. Returns { digits, confidence, found, handwritten, warpedCanvas }
    // or throws with a user-readable message.
    async function scanImageFile(file, onStatus = () => {}) {
        onStatus('Reading image...');
        const workerReady = getWorker(); // start loading OCR in parallel
        const bitmap = await createImageBitmap(file);
        const scale = Math.min(1, MAX_DIM / Math.max(bitmap.width, bitmap.height));
        const w = Math.round(bitmap.width * scale), h = Math.round(bitmap.height * scale);
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(bitmap, 0, 0, w, h);
        bitmap.close && bitmap.close();

        onStatus('Finding the grid...');
        await new Promise(r => setTimeout(r)); // let the status repaint
        const result = processImage(ctx.getImageData(0, 0, w, h).data, w, h);
        if (!result) throw new Error('No sudoku grid found. Try a closer, straighter photo.');
        const found = result.cells.filter(g => g && g.printed).length;
        if (found < 10) throw new Error(`Only ${found} printed digits found. Is the whole grid in the photo?`);

        onStatus('Loading digit reader...');
        const worker = await workerReady;
        const ocr = await readDigits(
            worker,
            result.cells,
            g => grayToCanvas(g.data, g.width, g.height),
            (n, total, retry) => onStatus(`${retry ? 'Re-checking' : 'Reading'} digits ${n}/${total}...`)
        );
        return { ...ocr, warpedCanvas: grayToCanvas(result.warped, SIZE, SIZE) };
    }

    return {
        // browser
        scanImageFile,
        // core (exported for testing)
        toGray, processImage, readDigits, configureWorker, homography, SIZE, CELL,
    };
})();

if (typeof module !== 'undefined') module.exports = SudokuScanner;
