import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

// Load .env if present. Node >=20.6 exposes loadEnvFile; ignore if there is no file.
try {
  process.loadEnvFile();
} catch {
  /* no .env — rely on the ambient environment */
}

const PUBLIC_DIR = fileURLToPath(new URL('./public/', import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const VENICE_API_KEY = process.env.VENICE_API_KEY;
const VENICE_EDIT_URL = 'https://api.venice.ai/api/v1/image/edit';

// Request bodies carry a base64 PNG, which inflates the raw pixels by ~4/3.
// Venice caps input images at 25MB, so 36MB of JSON is a comfortable ceiling.
const MAX_BODY_BYTES = 36 * 1024 * 1024;

// Venice's edit models. `qwen-edit` is the documented default and the most
// reliable instruction-follower for "extend the scene" prompts.
const EDIT_MODELS = [
  { id: 'qwen-edit', label: 'Qwen Edit — default, best instruction following' },
  { id: 'firered-image-edit', label: 'FireRed Image Edit' },
  { id: 'flux-2-max-edit', label: 'FLUX.2 Max Edit — highest fidelity' },
  { id: 'gpt-image-2-edit', label: 'GPT Image 2 Edit' },
  { id: 'luma-uni-1-edit', label: 'Luma Uni 1 Edit' },
  { id: 'grok-imagine-edit', label: 'Grok Imagine Edit' },
];

const ASPECT_RATIOS = ['auto', '1:1', '3:2', '4:3', '16:9', '21:9', '2:3', '3:4', '4:5', '9:16'];
const RESOLUTIONS = ['1K', '2K', '4K'];
const OUTPUT_FORMATS = ['png', 'jpeg', 'webp'];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Image is too large. Keep it under ~25MB.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function serveStatic(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const rel = url.pathname === '/' ? 'index.html' : normalize(url.pathname).replace(/^(\.\.[/\\])+/, '').replace(/^[/\\]+/, '');
  const filePath = join(PUBLIC_DIR, rel);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }

  try {
    const file = await readFile(filePath);
    res.writeHead(200, {
      'content-type': MIME_TYPES[extname(filePath)] || 'application/octet-stream',
      'content-length': file.length,
      'cache-control': 'no-store',
    });
    res.end(file);
  } catch {
    sendJson(res, 404, { error: 'Not found' });
  }
}

function pickOne(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

/**
 * Strips a data: URL prefix and validates the payload looks like base64.
 * Venice accepts a bare base64 string for the `image` field.
 */
function normaliseImage(input) {
  if (typeof input !== 'string' || input.length === 0) {
    throw Object.assign(new Error('No image was supplied.'), { status: 400 });
  }
  const base64 = input.startsWith('data:') ? input.slice(input.indexOf(',') + 1) : input;
  if (!/^[A-Za-z0-9+/=\s]+$/.test(base64.slice(0, 256))) {
    throw Object.assign(new Error('The image payload is not valid base64.'), { status: 400 });
  }
  return base64.replace(/\s/g, '');
}

async function handleExpand(req, res) {
  if (!VENICE_API_KEY) {
    sendJson(res, 500, {
      error: 'VENICE_API_KEY is not set. Copy .env.example to .env and add your key, then restart.',
    });
    return;
  }

  const raw = await readBody(req);
  let payload;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    sendJson(res, 400, { error: 'Malformed request body.' });
    return;
  }

  const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
  if (prompt.length === 0) {
    sendJson(res, 400, { error: 'A prompt is required.' });
    return;
  }

  let image;
  try {
    image = normaliseImage(payload.image);
  } catch (err) {
    sendJson(res, err.status || 400, { error: err.message });
    return;
  }

  const body = {
    model: pickOne(payload.model, EDIT_MODELS.map((m) => m.id), 'qwen-edit'),
    image,
    prompt: prompt.slice(0, 32768),
    aspect_ratio: pickOne(payload.aspect_ratio, ASPECT_RATIOS, 'auto'),
    resolution: pickOne(payload.resolution, RESOLUTIONS, '1K'),
    output_format: pickOne(payload.output_format, OUTPUT_FORMATS, 'png'),
    safe_mode: payload.safe_mode !== false,
  };

  let upstream;
  try {
    upstream = await fetch(VENICE_EDIT_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${VENICE_API_KEY}`,
        'content-type': 'application/json',
        accept: 'image/*, application/json',
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    sendJson(res, 502, { error: `Could not reach the Venice API: ${err.message}` });
    return;
  }

  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => '');
    let message = detail;
    try {
      const parsed = JSON.parse(detail);
      message = parsed.error?.message || parsed.error || parsed.message || detail;
    } catch {
      /* upstream returned a non-JSON error body; use it verbatim */
    }
    sendJson(res, upstream.status, {
      error: message || `Venice returned HTTP ${upstream.status}.`,
      contentViolation: upstream.headers.get('x-venice-is-content-violation') === 'true',
    });
    return;
  }

  const buffer = Buffer.from(await upstream.arrayBuffer());
  const contentType = upstream.headers.get('content-type') || `image/${body.output_format}`;

  sendJson(res, 200, {
    image: `data:${contentType};base64,${buffer.toString('base64')}`,
    model: upstream.headers.get('x-venice-model-name') || body.model,
    blurred: upstream.headers.get('x-venice-is-blurred') === 'true',
  });
}

const server = createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === 'GET' && pathname === '/api/config') {
      sendJson(res, 200, {
        models: EDIT_MODELS,
        aspectRatios: ASPECT_RATIOS,
        resolutions: RESOLUTIONS,
        outputFormats: OUTPUT_FORMATS,
        hasApiKey: Boolean(VENICE_API_KEY),
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/expand') {
      await handleExpand(req, res);
      return;
    }

    if (req.method === 'GET') {
      await serveStatic(req, res);
      return;
    }

    sendJson(res, 405, { error: 'Method not allowed' });
  } catch (err) {
    if (res.headersSent) return;
    sendJson(res, err.status || 500, { error: err.message || 'Unexpected server error.' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`\n  Scene Expander running at http://${HOST}:${PORT}`);
  if (!VENICE_API_KEY) {
    console.log('  WARNING: VENICE_API_KEY is not set — requests will fail until you add it to .env\n');
  } else {
    console.log('  Venice API key loaded. Images are held in memory only; nothing is written to disk.\n');
  }
});
