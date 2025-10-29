# transcribe.py
import sys
import json
import os
from faster_whisper import WhisperModel

def log_err(obj):
    print(json.dumps(obj, ensure_ascii=False), file=sys.stderr)

if len(sys.argv) < 3:
    log_err({"level": "error", "msg": "Usage: python transcribe.py <audio_file> <output_file>"})
    sys.exit(1)

audio_file = sys.argv[1]
output_file = sys.argv[2]

model_size = os.environ.get("WHISPER_MODEL_SIZE", "tiny")  # tiny/base/small/medium/large
device = os.environ.get("WHISPER_DEVICE", "cpu")           # cpu/cuda
compute_type = os.environ.get("WHISPER_COMPUTE_TYPE", "int8")  # int8/int8_float16/float16/float32

try:
    log_err({"level": "info", "msg": "Loading Whisper model", "model": model_size, "device": device, "compute_type": compute_type})
    model = WhisperModel(model_size, device=device, compute_type=compute_type)

    # Transcribe
    log_err({"level": "info", "msg": "Transcribing audio", "file": audio_file})
    # You can tweak params: vad_filter=True, temperature=0, etc.
    segments, info = model.transcribe(
        audio_file,
        beam_size=5,
        vad_filter=True  # helps skip long silences
    )

    # Collect transcript
    parts = []
    for segment in segments:
        if segment.text:
            parts.append(segment.text.strip())
    transcript = " ".join(parts).strip()

    # Write transcript to file (empty if no speech)
    with open(output_file, 'w', encoding='utf-8') as f:
        f.write(transcript)

    log_err({"level": "info", "msg": "Transcription complete", "language": getattr(info, "language", None)})

    # Exit 0 for success even if transcript is empty
    sys.exit(0)

except Exception as e:
    # Do not write the error into the transcript file; just log and exit non-zero
    log_err({"level": "error", "msg": str(e)})
    # Ensure output file exists but is empty (optional)
    try:
        with open(output_file, 'w', encoding='utf-8') as f:
            f.write("")
    except:
        pass
    sys.exit(1)