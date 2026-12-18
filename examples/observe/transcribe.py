import sys
import subprocess
from pathlib import Path
import numpy as np
from pywhispercpp.model import Model

source = Path(sys.argv[1]).resolve(strict=True)
model = Path(__file__).with_name('ggml-small-q5_1.bin').resolve(strict=True)
pcm = subprocess.check_output([
    '/usr/bin/ffmpeg', '-nostdin', '-v', 'error', '-protocol_whitelist', 'file',
    '-format_whitelist', 'ogg,mp3,wav,flac,matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,aac',
    '-i', str(source), '-map', '0:a:0', '-t', '601', '-ar', '16000', '-ac', '1', '-f', 'f32le', '-'
], timeout=30)
samples = np.frombuffer(pcm, np.float32)
if len(samples) > 16000 * 600:
    raise SystemExit('Audio exceeds ten minutes')
if samples.size and np.max(np.abs(samples)) > .001:
    engine = Model(str(model), n_threads=4, language='ru', print_progress=False,
                   print_realtime=False, print_timestamps=False, redirect_whispercpp_logs_to=None)
    print(' '.join(s.text.strip() for s in engine.transcribe(samples)).strip())
