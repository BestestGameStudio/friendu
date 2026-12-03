#!/usr/bin/env python3
"""Ming 3.0 TTS (0.5B, MLX) as a local HTTP service for friendu.

    ~/.venvs/mlx-ming/bin/python scripts/ming_tts_server.py [--port 8190]

POST /generate  body: {"text": "...", "voice": optional}
  -> 200, body = raw float32 little-endian mono samples, header X-Sample-Rate: <Hz>
Listens on 127.0.0.1 only. One request at a time (MLX model is shared)."""
import argparse, hashlib, json, os, random, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import mlx.core as mx
import numpy as np
from mlx_audio.tts.utils import load_model

MODEL_ID = 'mlx-community/Ming-3.0-tts-0.5B-bf16'
# Each sentence gets a random built-in voice (on purpose: the call likes it). A request that names
# one of these voices gets that voice instead.
# MING_VOICES (comma list) overrides the set, e.g. Chinese voices for Mandarin replies.
BUILTIN_VOICES = [v for v in os.environ.get('MING_VOICES', '').split(',') if v] or ['US_James', 'US_Emma', 'UK_George', 'UK_Charlotte', 'US_Stella']
# Languages a request may ask for (lang field); MING_LANG sets the language code (en default; fr, de, es, ko, ja are supported; Chinese auto).
LANG = os.environ.get('MING_LANG', 'en')
LANGS = {'en', 'fr', 'de', 'es', 'zh', 'ko', 'ja'}
# MING_INSTRUCT: a free-form voice description (e.g. "a low, gravelly, deliberate middle-aged man").
# When set, every request uses that generated voice instead of the built-in speakers.
INSTRUCT = os.environ.get('MING_INSTRUCT', '').strip() or None
# MING_REF_AUDIO + MING_REF_TEXT: clone one fixed reference clip for every sentence. This keeps the
# same voice from line to line (a description alone is re-sampled each time and drifts).
REF_AUDIO = os.environ.get('MING_REF_AUDIO', '').strip() or None
REF_TEXT = os.environ.get('MING_REF_TEXT', '').strip() or None
lock = threading.Lock()
model = None  # loaded in main() before serving


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):  # quiet: the bot's log stays readable
        pass

    def do_POST(self):
        if self.path != '/generate':
            self.send_error(404)
            return
        try:
            body = json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0))) or b'{}')
            text = (body.get('text') or '').strip()
            if not text:
                raise ValueError('missing "text"')
            # Default: no voice, so Ming chooses the speaker itself (it can change per sentence).
            # A request may name a built-in voice to pin it.
            voice = body.get('voice') if body.get('voice') in BUILTIN_VOICES else None
            lang = body.get('lang') if body.get('lang') in LANGS else LANG
            with lock:
                chunks, rate = [], None
                if REF_AUDIO and REF_TEXT:
                    extra = {'ref_audio': REF_AUDIO, 'ref_text': REF_TEXT}
                    voice_arg = None
                else:
                    extra = {'instruct': INSTRUCT, 'use_zero_spk_emb': True} if INSTRUCT else {}
                    voice_arg = None if INSTRUCT else voice
                for result in model.generate(text, voice=voice_arg, lang_code=lang, **extra):
                    chunks.append(np.array(result.audio, dtype=np.float32).reshape(-1))
                    rate = result.sample_rate
            if not chunks:
                raise ValueError('no audio produced')
            audio = np.concatenate(chunks).astype('<f4').tobytes()
            # Ming does not report the speaker it chose when no voice is set; a fingerprint of the
            # samples lets repeated voices be matched across lines.
            fingerprint = hashlib.sha1(audio).hexdigest()[:8]
            print(f'[ming] voice={"clone" if REF_AUDIO else ("instruct" if INSTRUCT else (voice or "default"))} fp={fingerprint} lang={lang} sample_rate={rate} text={text[:80]!r}', flush=True)
        except Exception as err:  # report, keep serving
            msg = json.dumps({'error': str(err)}).encode()
            self.send_response(400)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(msg)))
            self.end_headers()
            self.wfile.write(msg)
            return
        self.send_response(200)
        self.send_header('Content-Type', 'application/octet-stream')
        self.send_header('X-Sample-Rate', str(rate))
        self.send_header('Content-Length', str(len(audio)))
        self.end_headers()
        self.wfile.write(audio)


def main():
    global model
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', type=int, default=8190)
    args = ap.parse_args()
    print(f'[ming] loading {MODEL_ID}', flush=True)
    model = load_model(MODEL_ID)
    server = ThreadingHTTPServer(('127.0.0.1', args.port), Handler)
    print(f'[ming] ready on http://127.0.0.1:{args.port}', flush=True)
    server.serve_forever()


if __name__ == '__main__':
    sys.exit(main())
