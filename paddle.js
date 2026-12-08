let enginePromise;

async function getEngine() {
  if (!enginePromise) {
    enginePromise = import('@paddleocr/paddleocr-js').then(({ PaddleOCR }) =>
      PaddleOCR.create({
        lang: 'en',
        ocrVersion: 'PP-OCRv5',
        worker: true,
        ortOptions: {
          backend: 'auto',
          wasmPaths: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/',
          numThreads: 1,
          simd: true,
        },
      })
    );
    enginePromise.catch(() => { enginePromise = null; });
  }
  return enginePromise;
}

// Adapt PaddleOCR line boxes to the same shape used by the existing address
// extractor. OCR stays in the browser; only public model files are downloaded.
export async function recognizeWithPaddle(image, { maxSide = 1000 } = {}) {
  const engine = await getEngine();
  const [result] = await engine.predict(image, {
    textDetLimitType: 'max',
    textDetLimitSideLen: maxSide,
  });
  const items = (result?.items || [])
    .filter((item) => item.text?.trim() && item.poly?.length)
    .map((item) => {
      const xs = item.poly.map(([x]) => x);
      const ys = item.poly.map(([, y]) => y);
      return {
        text: item.text.trim(),
        confidence: item.score,
        bbox: {
          x0: Math.min(...xs),
          y0: Math.min(...ys),
          x1: Math.max(...xs),
          y1: Math.max(...ys),
        },
      };
    })
    .sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);

  const lines = items.map(({ text, bbox, confidence }) => ({
    words: [{ text, confidence, bbox }],
  }));
  const data = {
    text: items.map((item) => item.text).join('\n'),
    confidence: items.length
      ? (items.reduce((sum, item) => sum + (item.confidence || 0), 0) / items.length) * 100
      : 0,
    blocks: lines.length ? [{ paragraphs: [{ lines }] }] : [],
  };
  return data;
}
