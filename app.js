import { extractAddressFromRegions, cleanAddressText } from './address.js';
import { regionsFromOcr } from './layout.js';
import { openNavigation } from './nav.js';
import { initAnalytics, track } from './analytics.js';
import { recognizeWithPaddle } from './paddle.js';

const $ = (id) => document.getElementById(id);
const screens = ['home', 'processing', 'result'];
const show = (name) => screens.forEach((s) => $(s).classList.toggle('active', s === name));
const offlineCacheReady = 'serviceWorker' in navigator
  ? navigator.serviceWorker.register(new URL('sw.js', document.baseURI))
      .then(() => navigator.serviceWorker.ready)
      .catch((err) => { console.warn('Offline caching is unavailable.', err); return null; })
  : Promise.resolve(null);

let workerPromise = null;
let tesseractScriptPromise = null;
let progressCb = () => {};
let photo = null; // full-colour canvas of the last photo (used for "select area")

function loadTesseractScript() {
  if (window.Tesseract) return Promise.resolve();
  if (!tesseractScriptPromise) {
    tesseractScriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
      script.async = true;
      script.onload = resolve;
      script.onerror = () => {
        tesseractScriptPromise = null;
        reject(new Error('Could not load the backup text reader.'));
      };
      document.head.appendChild(script);
    });
  }
  return tesseractScriptPromise;
}

// Load the backup OCR only when PaddleOCR cannot produce a usable address.
function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      await loadTesseractScript();
      return window.Tesseract.createWorker('eng', 1, { logger: (m) => progressCb(m) });
    })();
    workerPromise.catch(() => (workerPromise = null));
  }
  return workerPromise;
}

// ---------- image helpers ----------

async function loadPhoto(file) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    bitmap = await new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = rej;
      img.src = URL.createObjectURL(file);
    });
  }
  const MAX = 2400;
  const scale = Math.min(1, MAX / Math.max(bitmap.width, bitmap.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bitmap.width * scale);
  c.height = Math.round(bitmap.height * scale);
  c.getContext('2d').drawImage(bitmap, 0, 0, c.width, c.height);
  return c;
}

// Copy a region of the photo, scaled so text is big enough for OCR, as grayscale.
function grayRegion(src, x = 0, y = 0, w = src.width, h = src.height, minWidth = 0, maxSide = 2000) {
  let scale = Math.min(maxSide / Math.max(w, h), 1);
  if (minWidth && w * scale < minWidth) scale = Math.min(minWidth / w, maxSide / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * scale));
  c.height = Math.max(1, Math.round(h * scale));
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, x, y, w, h, 0, 0, c.width, c.height);
  const img = ctx.getImageData(0, 0, c.width, c.height);
  const px = img.data;
  let min = 255, max = 0;
  for (let i = 0; i < px.length; i += 4) {
    const g = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
    px[i] = g;
    if (g < min) min = g;
    if (g > max) max = g;
  }
  const range = Math.max(1, max - min);
  for (let i = 0; i < px.length; i += 4) px[i] = px[i + 1] = px[i + 2] = ((px[i] - min) * 255) / range;
  ctx.putImageData(img, 0, 0);
  return c;
}

// Adaptive black/white (Bradley): handles shadows and uneven light on phone photos.
function binarize(gray) {
  const { width: w, height: h } = gray;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(gray, 0, 0);
  const img = ctx.getImageData(0, 0, w, h);
  const px = img.data;
  const integral = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += px[(y * w + x) * 4];
      integral[(y + 1) * (w + 1) + x + 1] = integral[y * (w + 1) + x + 1] + row;
    }
  }
  const s = Math.max(8, Math.round(w / 16)) >> 1;
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - s), y1 = Math.min(h - 1, y + s);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - s), x1 = Math.min(w - 1, x + s);
      const count = (x1 - x0 + 1) * (y1 - y0 + 1);
      const sum =
        integral[(y1 + 1) * (w + 1) + x1 + 1] - integral[y0 * (w + 1) + x1 + 1] -
        integral[(y1 + 1) * (w + 1) + x0] + integral[y0 * (w + 1) + x0];
      const i = (y * w + x) * 4;
      const v = px[i] * count < sum * 0.85 ? 0 : 255;
      px[i] = px[i + 1] = px[i + 2] = v;
    }
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

// psm 3 = automatic page layout, 6 = one block of text, 11 = scattered text (forms/notices)
async function ocr(canvas, psm) {
  const worker = await getWorker();
  await worker.setParameters({ tessedit_pageseg_mode: String(psm) });
  const { data } = await worker.recognize(canvas, {}, { text: true, blocks: true });
  return data;
}

function setProgress(pct, text) {
  $('bar').style.width = `${Math.round(pct)}%`;
  if (text) $('status').textContent = text;
}

// ---------- result screen ----------

const mapEmbed = (q) => `https://maps.google.com/maps?q=${encodeURIComponent(q)}&z=16&output=embed`;

let mapTimer;
function updateMap() {
  const q = $('addressBox').value.trim();
  $('confirmBtn').disabled = !q;
  if (q) $('notice').hidden = true;
  clearTimeout(mapTimer);
  mapTimer = setTimeout(() => {
    $('map').src = q ? mapEmbed(q) : 'about:blank';
  }, 600);
}

function showResult(r, scanWarning = '') {
  $('addressBox').value = r.address;
  const conf = $('conf');
  conf.className = `conf ${r.confidence}`;
  conf.textContent = { high: 'Confident', medium: 'Please check', low: 'Please check', none: 'Not found' }[r.confidence];
  const found = !!r.address;
  $('notice').hidden = found && !scanWarning;
  $('notice').textContent = scanWarning ||
    'No address found. Select the address on the photo below or scan the bill again.';
  $('map').src = 'about:blank';
  show('result');
  setCropMode(!found);
  updateMap();
}

// ---------- scan flow ----------

async function handleFile(file) {
  if (!file) return;
  show('processing');
  $('preview').src = URL.createObjectURL(file);
  setProgress(5, 'Preparing image…');

  try {
    const src = await loadPhoto(file);
    await offlineCacheReady;
    photo = src;
    const gray = grayRegion(src);
    let paddleResult = null;
    let paddleRaw = '';
    let paddleError = null;

    // PaddleOCR handles the normal path by itself. The smaller Tesseract
    // reader is loaded only when PaddleOCR misses or returns a weak result.
    setProgress(8, 'Reading the bill on this device…');
    try {
      const paddleData = await recognizeWithPaddle(gray);
      paddleRaw = paddleData.text || '';
      paddleResult = extractAddressFromRegions(regionsFromOcr(paddleData), paddleRaw);
      if (paddleResult.address && paddleResult.confidence !== 'low') {
        setProgress(100, 'Done');
        showResult(paddleResult);
        return;
      }
    } catch (err) {
      paddleError = err;
      console.warn('PaddleOCR unavailable; trying the backup reader.', err);
    }

    // Use a larger detector image only for a miss or a weak first reading.
    // This keeps ordinary scans lighter while preserving detail for harder bills.
    if (!paddleError && (!paddleResult?.address || paddleResult.confidence === 'low')) {
      setProgress(14, 'Taking a closer reading…');
      try {
        const closerData = await recognizeWithPaddle(gray, { maxSide: 1800 });
        const closerRaw = closerData.text || '';
        const closerResult = extractAddressFromRegions(regionsFromOcr(closerData), closerRaw);
        if (closerResult.address) {
          const differs = paddleResult?.address &&
            paddleResult.address.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() !==
            closerResult.address.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
          paddleResult = differs ? { ...closerResult, confidence: 'low' } : closerResult;
          paddleRaw = closerRaw;
          if (paddleResult.confidence !== 'low') {
            setProgress(100, 'Done');
            showResult(paddleResult);
            return;
          }
        }
      } catch (err) {
        console.warn('Higher-detail PaddleOCR pass failed.', err);
      }
    }

    let pass = 1;
    progressCb = (m) => {
      if (m.status === 'recognizing text') {
        const base = [0, 24, 55, 78][pass];
        const label = pass === 1 ? 'Checking with backup reader…' : 'Looking for a clearer reading…';
        setProgress(base + m.progress * 16, `${label} ${Math.round(m.progress * 100)}%`);
      } else if (m.status && pass === 1) {
        setProgress(12 + (m.progress || 0) * 10, 'Loading backup reader (first use only)…');
      }
    };
    setProgress(12, paddleError ? 'Starting the backup reader…' : 'Checking the uncertain address…');
    await getWorker();

    const candidates = [];
    const confidenceRank = { high: 3, medium: 2, low: 1, none: 0 };
    const makeCandidate = (data, passNumber) => {
      const result = extractAddressFromRegions(regionsFromOcr(data), data.text || '');
      return {
        result,
        pass: passNumber,
        ocrConfidence: Number(data.confidence) || 0,
        key: result.address.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(),
      };
    };
    const chooseCandidate = (pool) => {
      const votes = new Map();
      pool.forEach((c) => votes.set(c.key, (votes.get(c.key) || 0) + 1));
      return [...pool].sort((a, b) =>
        (votes.get(b.key) - votes.get(a.key)) ||
        (confidenceRank[b.result.confidence] - confidenceRank[a.result.confidence]) ||
        ((b.result.method === 'label') - (a.result.method === 'label')) ||
        (b.result.score - a.result.score) ||
        (b.ocrConfidence - a.ocrConfidence) ||
        (a.pass - b.pass)
      )[0];
    };

    pass = 1;
    const firstData = await ocr(gray, 3);
    const first = makeCandidate(firstData, 1);
    if (first.result.address) candidates.push(first);
    const paddleCandidate = paddleResult?.address ? {
      result: paddleResult,
      pass: 0,
      ocrConfidence: 0,
      key: paddleResult.address.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(),
    } : null;

    // Retry only when Tesseract is weak, or when it disagrees with PaddleOCR.
    const readersAgree = paddleCandidate && first.result.address && paddleCandidate.key === first.key;
    const needSecondPass = !first.result.address ||
      (!readersAgree && (first.result.confidence !== 'high' || !!paddleCandidate));
    if (needSecondPass) {
      pass = 2;
      const secondData = await ocr(binarize(gray), 11);
      const second = makeCandidate(secondData, 2);
      if (second.result.address) candidates.push(second);

      // A receipt is usually one text block; this layout mode can read it
      // differently from the scattered-text pass above.
      const tesseractBest = chooseCandidate(candidates);
      const moreReadersAgree = paddleCandidate && tesseractBest &&
        paddleCandidate.key === tesseractBest.key;
      if (!tesseractBest || (!moreReadersAgree &&
          (tesseractBest.result.confidence !== 'high' || !!paddleCandidate))) {
        pass = 3;
        const thirdData = await ocr(gray, 6);
        const third = makeCandidate(thirdData, 3);
        if (third.result.address) candidates.push(third);
      }
    }

    const tesseractCandidate = chooseCandidate(candidates);
    const readersDisagree = paddleCandidate && tesseractCandidate &&
      paddleCandidate.key !== tesseractCandidate.key;
    const best = readersDisagree ? paddleCandidate : (tesseractCandidate || paddleCandidate);
    const usedBackup = !!tesseractCandidate;
    const r = best
      ? {
          ...best.result,
          ...(readersDisagree || usedBackup && (paddleError || !paddleCandidate)
            ? { confidence: 'low' }
            : {}),
        }
      : first.result;
    const warning = readersDisagree
      ? 'The two readers disagree about this address. Check the street name against the bill before navigating.'
      : usedBackup && (paddleError || !paddleCandidate)
        ? 'This address came from the backup reader. Check the street spelling before navigating.'
        : '';
    setProgress(100, 'Done');
    showResult(r, warning);
  } catch (err) {
    console.error(err);
    alert('Could not read the photo. Please check your internet connection (needed the first time) and try again.');
    show('home');
  } finally {
    $('fileInput').value = '';
  }
}

// ---------- "select the address on the photo" ----------

let sel = null; // selection in photo pixels {x, y, w, h}

function setCropMode(on) {
  $('cropPanel').hidden = !on;
  $('mapWrap').hidden = on;
  $('selectBtn').textContent = on ? 'Show map' : '✂ Select the address on the photo';
  if (on && photo) {
    const c = $('cropCanvas');
    c.width = photo.width;
    c.height = photo.height;
    c.getContext('2d').drawImage(photo, 0, 0);
    sel = null;
    $('cropBox').hidden = true;
    $('cropLens').hidden = true;
    $('readAreaBtn').disabled = true;
  }
}

function setupCrop() {
  const area = $('cropArea');
  const box = $('cropBox');
  const lens = $('cropLens');
  const lensCanvas = $('cropLensCanvas');
  let start = null;
  const pos = (e) => {
    const r = $('cropCanvas').getBoundingClientRect();
    return {
      x: Math.min(Math.max(e.clientX - r.left, 0), r.width),
      y: Math.min(Math.max(e.clientY - r.top, 0), r.height),
      r,
    };
  };
  const draw = (a, b) => {
    const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
    const w = Math.abs(a.x - b.x), h = Math.abs(a.y - b.y);
    Object.assign(box.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` });
    box.hidden = false;
    const k = photo.width / a.r.width;
    sel = { x: x * k, y: y * k, w: w * k, h: h * k };
    $('readAreaBtn').disabled = w < 20 || h < 10;
    const ctx = lensCanvas.getContext('2d');
    const zoom = 2.5;
    const sw = lensCanvas.width / zoom * (photo.width / b.r.width);
    const sh = lensCanvas.height / zoom * (photo.height / b.r.height);
    const sx = Math.max(0, Math.min(photo.width - sw, b.x * photo.width / b.r.width - sw / 2));
    const sy = Math.max(0, Math.min(photo.height - sh, b.y * photo.height / b.r.height - sh / 2));
    ctx.clearRect(0, 0, lensCanvas.width, lensCanvas.height);
    ctx.drawImage(photo, sx, sy, sw, sh, 0, 0, lensCanvas.width, lensCanvas.height);
    const lensWidth = 152, lensHeight = 104;
    const left = Math.max(4, Math.min(area.clientWidth - lensWidth - 4, b.x - lensWidth / 2));
    const top = b.y > lensHeight + 24 ? b.y - lensHeight - 20 : Math.min(area.clientHeight - lensHeight - 4, b.y + 20);
    lens.style.left = `${left}px`;
    lens.style.top = `${Math.max(4, top)}px`;
    lens.hidden = false;
  };
  area.addEventListener('pointerdown', (e) => {
    if (!photo) return;
    e.preventDefault();
    area.setPointerCapture(e.pointerId);
    start = pos(e);
  });
  area.addEventListener('pointermove', (e) => start && draw(start, pos(e)));
  area.addEventListener('pointerup', (e) => {
    if (start) draw(start, pos(e));
    start = null;
    lens.hidden = true;
  });
  area.addEventListener('pointercancel', () => { start = null; lens.hidden = true; });
}

async function readSelectedArea() {
  if (!sel || !photo) return;
  const btn = $('readAreaBtn');
  btn.disabled = true;
  progressCb = (m) => {
    if (m.status === 'recognizing text') btn.textContent = `Reading… ${Math.round(m.progress * 100)}%`;
  };
  try {
    // Enlarge small selections so letters are big enough to read.
    const gray = grayRegion(photo, sel.x, sel.y, sel.w, sel.h, 1400, 3000);
    let data = await ocr(gray, 6);
    let r = cleanAddressText(data.text || '');
    if (!r.address) {
      data = await ocr(binarize(gray), 6);
      r = cleanAddressText(data.text || '');
    }
    btn.textContent = 'Read selected area';
    if (!r.address) {
      $('notice').hidden = false;
      $('notice').textContent =
        'Still could not read it. The text may be handwritten or blurry — retake a closer, sharper photo, or type the address above.';
      btn.disabled = false;
      return;
    }
    showResult({ ...r, confidence: r.confidence === 'none' ? 'low' : r.confidence });
  } catch (err) {
    console.error(err);
    btn.textContent = 'Read selected area';
    btn.disabled = false;
  }
}

// ---------- wiring ----------

$('cameraBtn').addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', (e) => {
  if (e.target.files[0]) track('camera-scan', 'Camera scan');
  handleFile(e.target.files[0]);
});
$('retryBtn').addEventListener('click', () => {
  show('home');
  $('map').src = 'about:blank';
});
$('confirmBtn').addEventListener('click', () => {
  const q = $('addressBox').value.trim();
  if (q) openNavigation(q);
});
$('selectBtn').addEventListener('click', () => setCropMode($('cropPanel').hidden));
$('readAreaBtn').addEventListener('click', () => {
  track('select-area', 'Select area to extract address');
  readSelectedArea();
});
initAnalytics();
setupCrop();
