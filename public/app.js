/**
 * Scene Expander — client logic.
 *
 * Venice's /image/edit endpoint edits an image in place; it has no outpaint mode
 * and will not grow a canvas on its own. So the zoom-out is staged here:
 *
 *   1. Build a larger canvas in the target aspect ratio.
 *   2. Fill it with a heavily blurred, over-scaled copy of the source. This gives
 *      the model plausible colour and lighting to build on instead of flat pixels,
 *      which is what stops it from painting a literal border or picture frame.
 *   3. Draw the source sharp and centred at 1/zoom scale.
 *   4. Ask the model to keep the sharp region untouched and resolve the blurred
 *      surround into a continuous scene.
 *
 * The sharp/blurred contrast is doing the work of a mask.
 */

const els = {
  form: document.getElementById('form'),
  drop: document.getElementById('drop'),
  dropEmpty: document.getElementById('dropEmpty'),
  file: document.getElementById('file'),
  preview: document.getElementById('preview'),
  clear: document.getElementById('clear'),
  zoom: document.getElementById('zoom'),
  zoomValue: document.getElementById('zoomValue'),
  scene: document.getElementById('scene'),
  model: document.getElementById('model'),
  aspect: document.getElementById('aspect'),
  resolution: document.getElementById('resolution'),
  format: document.getElementById('format'),
  safeMode: document.getElementById('safeMode'),
  submit: document.getElementById('submit'),
  status: document.getElementById('status'),
  resultCard: document.getElementById('resultCard'),
  result: document.getElementById('result'),
  resultMeta: document.getElementById('resultMeta'),
  download: document.getElementById('download'),
  again: document.getElementById('again'),
  reset: document.getElementById('reset'),
};

/** Data URL of whatever is currently being used as the source. */
let sourceDataUrl = null;
/** The originally uploaded image, so "Start over" can return to it. */
let originalDataUrl = null;
let busy = false;

const ASPECT_LABELS = {
  auto: 'Same shape as the source',
  '1:1': 'Square (1:1)',
  '3:2': 'Landscape (3:2)',
  '4:3': 'Landscape (4:3)',
  '16:9': 'Widescreen (16:9)',
  '21:9': 'Ultrawide (21:9)',
  '2:3': 'Portrait (2:3)',
  '3:4': 'Portrait (3:4)',
  '4:5': 'Portrait (4:5)',
  '9:16': 'Tall (9:16)',
};

// ---------------------------------------------------------------- setup

function fillSelect(select, values, labelFor = (v) => v) {
  select.replaceChildren(
    ...values.map((value) => {
      const option = document.createElement('option');
      option.value = typeof value === 'string' ? value : value.id;
      option.textContent = typeof value === 'string' ? labelFor(value) : value.label;
      return option;
    }),
  );
}

async function loadConfig() {
  try {
    const res = await fetch('/api/config');
    const cfg = await res.json();

    fillSelect(els.model, cfg.models);
    fillSelect(els.aspect, cfg.aspectRatios, (v) => ASPECT_LABELS[v] || v);
    fillSelect(els.resolution, cfg.resolutions);
    fillSelect(els.format, cfg.outputFormats, (v) => v.toUpperCase());
    els.resolution.value = '2K';

    if (!cfg.hasApiKey) {
      setStatus('No Venice API key configured. Add VENICE_API_KEY to .env and restart the server.', 'error');
    }
  } catch {
    setStatus('Could not reach the local server.', 'error');
  }
}

function setStatus(message, kind = '') {
  els.status.textContent = message;
  els.status.className = `status ${kind}`.trim();
}

// ---------------------------------------------------------------- input

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('That file could not be read as an image.'));
    img.src = src;
  });
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('That file could not be read.'));
    reader.readAsDataURL(file);
  });
}

async function acceptFile(file) {
  if (!file || !file.type.startsWith('image/')) {
    setStatus('Please choose an image file.', 'error');
    return;
  }
  if (file.size > 25 * 1024 * 1024) {
    setStatus('That image is over 25MB, which is more than the API accepts.', 'error');
    return;
  }
  try {
    const dataUrl = await readFileAsDataUrl(file);
    await loadImage(dataUrl); // validate before committing to it
    setSource(dataUrl, { isOriginal: true });
    setStatus('');
  } catch (err) {
    setStatus(err.message, 'error');
  }
}

function setSource(dataUrl, { isOriginal = false } = {}) {
  sourceDataUrl = dataUrl;
  if (isOriginal) originalDataUrl = dataUrl;

  els.preview.src = dataUrl;
  els.preview.hidden = false;
  els.dropEmpty.hidden = true;
  els.clear.hidden = false;
  els.submit.disabled = busy;
}

function clearSource() {
  sourceDataUrl = null;
  originalDataUrl = null;
  els.file.value = '';
  els.preview.removeAttribute('src');
  els.preview.hidden = true;
  els.dropEmpty.hidden = false;
  els.clear.hidden = true;
  els.submit.disabled = true;
  els.resultCard.hidden = true;
  setStatus('');
}

// ---------------------------------------------------------------- composition

function parseAspect(value, sourceWidth, sourceHeight) {
  if (value === 'auto' || !value.includes(':')) return sourceWidth / sourceHeight;
  const [w, h] = value.split(':').map(Number);
  return Number.isFinite(w) && Number.isFinite(h) && h > 0 ? w / h : sourceWidth / sourceHeight;
}

/**
 * Composes the padded canvas described at the top of this file.
 * Returns a PNG data URL ready to send to the API.
 */
async function composeExpandedCanvas(dataUrl, zoom, aspectValue) {
  const img = await loadImage(dataUrl);
  const ratio = parseAspect(aspectValue, img.naturalWidth, img.naturalHeight);

  // The canvas only needs enough resolution to survive the model's own
  // downscale, so cap it — a 4x zoom on a large photo would otherwise
  // produce an enormous, mostly-blurred payload.
  const sourceLongEdge = Math.max(img.naturalWidth, img.naturalHeight);
  const longEdge = Math.round(Math.min(2048, Math.max(768, sourceLongEdge * zoom)));

  const canvasWidth = ratio >= 1 ? longEdge : Math.round(longEdge * ratio);
  const canvasHeight = ratio >= 1 ? Math.round(longEdge / ratio) : longEdge;

  const canvas = document.createElement('canvas');
  canvas.width = canvasWidth;
  canvas.height = canvasHeight;
  const ctx = canvas.getContext('2d');

  // 1. Blurred surround. Drawn 15% oversized so the blur kernel never pulls in
  //    transparent pixels from beyond the canvas edge.
  const coverScale = Math.max(canvasWidth / img.naturalWidth, canvasHeight / img.naturalHeight) * 1.15;
  const coverWidth = img.naturalWidth * coverScale;
  const coverHeight = img.naturalHeight * coverScale;

  ctx.filter = `blur(${Math.round(longEdge / 22)}px)`;
  ctx.drawImage(
    img,
    (canvasWidth - coverWidth) / 2,
    (canvasHeight - coverHeight) / 2,
    coverWidth,
    coverHeight,
  );
  ctx.filter = 'none';

  // 2. Sharp source, contained within a centred box at 1/zoom of the canvas.
  const boxWidth = canvasWidth / zoom;
  const boxHeight = canvasHeight / zoom;
  const fitScale = Math.min(boxWidth / img.naturalWidth, boxHeight / img.naturalHeight);
  const drawWidth = img.naturalWidth * fitScale;
  const drawHeight = img.naturalHeight * fitScale;

  ctx.drawImage(
    img,
    (canvasWidth - drawWidth) / 2,
    (canvasHeight - drawHeight) / 2,
    drawWidth,
    drawHeight,
  );

  return canvas.toDataURL('image/png');
}

function buildPrompt(scene) {
  const setting = scene
    ? `The wider setting is: ${scene}.`
    : 'Infer the wider setting from the sharp central region itself.';

  return [
    'Zoom out to reveal the full scene.',
    'The sharp, in-focus rectangle in the centre is the reference. Preserve it exactly — same subject, same composition, same colours, same lighting. Do not redraw, retouch, crop or restyle any part of it.',
    'Replace the blurred area surrounding it with a photorealistic continuation of the same scene: extend the floor, walls, background, furniture and light sources outward so the entire frame reads as a single photograph taken from further back.',
    setting,
    'Keep perspective, focal length, depth of field, film grain and white balance consistent across the whole frame.',
    'The result must be one seamless photograph. Do not draw a border, frame, vignette, edge or any visible transition around the central region.',
  ].join(' ');
}

// ---------------------------------------------------------------- request

async function expand() {
  if (busy || !sourceDataUrl) return;

  busy = true;
  els.submit.disabled = true;
  els.again.disabled = true;
  setStatus('Expanding the scene — this usually takes 10–30 seconds', 'working');

  try {
    const zoom = Number(els.zoom.value);
    const aspect = els.aspect.value;
    const composed = await composeExpandedCanvas(sourceDataUrl, zoom, aspect);

    const res = await fetch('/api/expand', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        image: composed,
        prompt: buildPrompt(els.scene.value.trim()),
        model: els.model.value,
        // The canvas is already in the requested shape, so ask Venice to match
        // it rather than re-crop; 'auto' infers from what we sent.
        aspect_ratio: 'auto',
        resolution: els.resolution.value,
        output_format: els.format.value,
        safe_mode: els.safeMode.checked,
      }),
    });

    const payload = await res.json();

    if (!res.ok) {
      throw new Error(
        payload.contentViolation
          ? 'Venice blocked this request under its content policy. Turning off safe mode in Advanced options, or switching model, may change the outcome.'
          : payload.error || `Request failed (HTTP ${res.status}).`,
      );
    }

    showResult(payload);
    setStatus('');
  } catch (err) {
    setStatus(err.message, 'error');
  } finally {
    busy = false;
    els.submit.disabled = !sourceDataUrl;
    els.again.disabled = false;
  }
}

function showResult({ image, model, blurred }) {
  els.result.src = image;
  els.resultMeta.textContent = model || '';
  els.download.href = image;
  els.download.download = `expanded-scene.${els.format.value === 'jpeg' ? 'jpg' : els.format.value}`;
  els.resultCard.hidden = false;
  els.resultCard.scrollIntoView({ behavior: 'smooth', block: 'start' });

  if (blurred) {
    setStatus('Venice returned a blurred image because safe mode flagged the content.', 'error');
  }
}

// ---------------------------------------------------------------- events

els.drop.addEventListener('click', () => els.file.click());
els.drop.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    els.file.click();
  }
});

els.file.addEventListener('change', () => acceptFile(els.file.files[0]));

['dragenter', 'dragover'].forEach((type) =>
  els.drop.addEventListener(type, (event) => {
    event.preventDefault();
    els.drop.classList.add('dragging');
  }),
);

['dragleave', 'drop'].forEach((type) =>
  els.drop.addEventListener(type, (event) => {
    event.preventDefault();
    els.drop.classList.remove('dragging');
  }),
);

els.drop.addEventListener('drop', (event) => acceptFile(event.dataTransfer?.files?.[0]));

els.clear.addEventListener('click', (event) => {
  event.stopPropagation();
  clearSource();
});

els.zoom.addEventListener('input', () => {
  els.zoomValue.textContent = `${Number(els.zoom.value).toFixed(1)}×`;
});

els.form.addEventListener('submit', (event) => {
  event.preventDefault();
  expand();
});

els.again.addEventListener('click', () => {
  if (!els.result.src) return;
  setSource(els.result.src);
  expand();
});

els.reset.addEventListener('click', () => {
  if (originalDataUrl) setSource(originalDataUrl);
  els.resultCard.hidden = true;
  setStatus('');
  window.scrollTo({ top: 0, behavior: 'smooth' });
});

loadConfig();
