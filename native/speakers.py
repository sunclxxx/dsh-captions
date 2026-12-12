"""Meeting-only WASAPI loopback. Only time ranges and session-local numbers leave this process."""
import json
import os
import queue
import sys
import threading
import time
from pathlib import Path

import numpy as np
import sherpa_onnx


def send(kind, **fields):
    print(json.dumps(dict(type=kind, **fields)), flush=True)


class Voices:
    def __init__(self):
        config = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
            model=str(Path(sys.prefix) / "speaker.onnx"), num_threads=1)
        self.extractor = sherpa_onnx.SpeakerEmbeddingExtractor(config)
        self.profiles = []

    def classify(self, samples):
        if len(samples) < 12800 or np.max(np.abs(samples)) < 0.008:
            return None
        stream = self.extractor.create_stream()
        stream.accept_waveform(sample_rate=16000, waveform=samples)
        stream.input_finished()
        if not self.extractor.is_ready(stream):
            return None
        vector = np.asarray(self.extractor.compute(stream), dtype=np.float32)
        norm = np.linalg.norm(vector)
        if not np.isfinite(norm) or norm < 1e-6:
            return None
        vector /= norm
        if self.profiles:
            scores = np.array(self.profiles) @ vector
            index = int(scores.argmax())
            if scores[index] >= 0.57:
                if scores[index] >= 0.65:
                    center = self.profiles[index] * 0.8 + vector * 0.2
                    self.profiles[index] = center / np.linalg.norm(center)
                return index + 1
            # Avoid adding another voice for a short phrase or an ambiguous match.
            if scores[index] > 0.49 or len(self.profiles) >= 32:
                return None
        if len(samples) < 17600:
            return None
        self.profiles.append(vector)
        return len(self.profiles)


class Windows:
    def __init__(self, voices):
        self.voices = voices
        self.reset()

    def reset(self):
        self.frames = []
        self.quiet = 0
        self.new = 0
        self.last = 0

    def emit(self):
        if self.new == 0:
            return
        frames = self.frames[:len(self.frames) - self.quiet]
        if len(frames) < 8:
            return
        number = self.voices.classify(np.concatenate([s for _, s in frames]))
        if number:
            send("speaker", start=frames[0][0] - 100, end=frames[-1][0], number=number)
        self.new = 0

    def add(self, end, samples):
        if self.last and end - self.last > 350:
            self.emit()
            self.reset()
        self.last = end
        if samples is None or np.mean(samples * samples) < 0.000008:
            if not self.frames:
                return
            self.quiet += 1
            if self.quiet >= 4 or samples is None:
                self.emit()
                self.reset()
                return
        else:
            self.quiet = 0
            self.new += 1
        self.frames.append((end, samples))
        if len(self.frames) >= 18 and not self.quiet:
            self.emit()
            self.frames = self.frames[-9:]


def capture():
    import pyaudiowpatch as audio

    q = queue.Queue(maxsize=25)
    windows = Windows(Voices())

    def callback(data, frame_count, timing, status):
        try:
            q.put_nowait((time.time_ns() // 1000000, data))
        except queue.Full:
            pass
        return None, audio.paContinue

    with audio.PyAudio() as driver:
        device = driver.get_default_wasapi_loopback()
        if not device.get("isLoopbackDevice"):
            raise RuntimeError("No loopback device")
        rate = int(device["defaultSampleRate"])
        channels = int(device["maxInputChannels"])
        with driver.open(format=audio.paInt16, channels=channels, rate=rate, input=True,
                         input_device_index=int(device["index"]), frames_per_buffer=rate // 10,
                         stream_callback=callback) as stream:
            send("ready")
            while stream.is_active():
                try:
                    end, data = q.get(timeout=0.45)
                except queue.Empty:
                    windows.add(time.time_ns() // 1000000, None)
                    continue
                samples = np.frombuffer(data, dtype="<i2").reshape(-1, channels)
                mono = samples.mean(axis=1, dtype=np.float32) / 32768.0
                block = np.interp(np.arange(1600) * rate / 16000, np.arange(len(mono)), mono)
                windows.add(end, block.astype(np.float32))


def on_parent_exit():
    # The host closes this pipe on stop or crash, even when WASAPI is stalled.
    sys.stdin.buffer.read(1)
    os._exit(0)


if __name__ == "__main__":
    threading.Thread(target=on_parent_exit, daemon=True).start()
    try:
        capture()
    except Exception:
        send("unavailable")
        sys.exit(1)
