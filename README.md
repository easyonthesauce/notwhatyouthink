# Scene Expander

A small local web tool that takes an image and re-frames it as part of a wider scene, using the
[Venice AI](https://docs.venice.ai/api-reference/api-spec) image edit API.

Upload an image into the form, pick how far out to pull, optionally describe the surroundings, and
you get back a single photograph that contains the original as its centre.

## Running it

Requires Node 18+ (uses the built-in `fetch` and HTTP server — there are no dependencies to install).

```bash
cp .env.example .env      # then add your Venice API key
npm start                 # http://127.0.0.1:8787
```

Get an API key at <https://venice.ai/settings/api>.

## How the zoom-out works

Venice's `/api/v1/image/edit` endpoint edits an image *in place*. It has no outpaint mode and will
not grow a canvas on its own, so the expansion is staged in the browser before the request goes out:

1. A larger canvas is created in the requested aspect ratio.
2. It is filled with a heavily blurred, over-scaled copy of the source. This matters — giving the
   model plausible colour and lighting to build on is what stops it painting a literal picture frame
   around the original.
3. The source is drawn sharp and centred at `1/zoom` scale.
4. The model is asked to leave the sharp region untouched and resolve the blurred surround into a
   continuous scene.

The sharp/blurred contrast does the job a mask would do in a purpose-built outpainting pipeline.

### Getting good results

- **Two modest steps beat one big one.** A 2× zoom followed by another 2× (via *Zoom out again*)
  holds together far better than a single 4×. Each pass has less to invent.
- **Describe the setting.** Left blank, the model guesses from the image alone and tends toward
  generic interiors. A sentence about the room, the light and the time of day changes the output
  substantially.
- **Model choice matters.** `qwen-edit` follows the "preserve the centre" instruction most
  reliably. `flux-2-max-edit` produces better texture but drifts more from the original.
- **If you see a visible seam**, drop the zoom factor. Large jumps leave the model too much blurred
  area to resolve and it starts treating the boundary as a real edge.

## Configuration

| Variable | Default | Notes |
| --- | --- | --- |
| `VENICE_API_KEY` | *(required)* | Read server-side only; never sent to the browser. |
| `PORT` | `8787` | |
| `HOST` | `127.0.0.1` | Loopback by default, so the tool is not exposed to your network. |

Advanced options in the UI map to Venice request fields: `model`, `resolution` (1K/2K/4K),
`output_format`, and `safe_mode` (Venice's content filter, on by default).

## Privacy

- Runs entirely on your own machine against your own API key.
- Images are held in memory for the duration of a request and never written to disk.
- Nothing is logged, cached, or persisted; refreshing the page discards everything.
- The one place your image does travel is the Venice API itself — see
  [Venice's privacy documentation](https://venice.ai/privacy) for what happens there.
- The server binds to loopback by default. Don't deploy this to a public host without adding
  authentication in front of it.

## A note on use

This handles other people's photographs. Only run images through it that you have the subject's
consent to process.

If you're here because an intimate image of someone is being circulated without their consent, the
things that actually remove it are:

- **[StopNCII.org](https://stopncii.org)** — hashes the image on-device (it never leaves) and blocks
  matching uploads across Meta, TikTok, Snapchat, Reddit, Bumble and others. Under 18:
  [Take It Down](https://takeitdown.ncmec.org).
- **Revenge Porn Helpline** (UK) — 0345 6000 459, <https://revengepornhelpline.org.uk>. They pursue
  removals on the victim's behalf.
- **Cyber Civil Rights Initiative** (US) — 844-878-2274.

Preserve the evidence before reporting: screenshots of the coercion, the accounts sharing it, dates
and usernames. Both coercing someone into sending an image and redistributing it are criminal
offences in most jurisdictions.
