#!/usr/bin/env python3
"""Generate clean, minimalist PNG icons (16, 32, 48, 128) for ClearSpeech Local."""
import math
import struct
import zlib
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "public" / "icons"
OUT.mkdir(parents=True, exist_ok=True)


def write_png(path: Path, width: int, height: int, rgba: bytes) -> None:
    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack("!I", len(data)) + tag + data + struct.pack("!I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    raw = b"".join(b"\x00" + rgba[y * width * 4 : (y + 1) * width * 4] for y in range(height))
    ihdr = struct.pack("!IIBBBBB", width, height, 8, 6, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")
    path.write_bytes(png)


def render_icon(size: int) -> bytes:
    buf = bytearray(size * size * 4)
    cx = (size - 1) / 2.0
    cy = (size - 1) / 2.0
    r_outer = size * 0.46
    bars = [0.28, 0.54, 0.84, 0.54, 0.28]
    bar_w = max(1.0, size * 0.085)
    gap = size * 0.145
    start_x = cx - (len(bars) - 1) * gap / 2.0

    for y in range(size):
        for x in range(size):
            dx, dy = x - cx, y - cy
            dist = math.hypot(dx, dy)
            idx = (y * size + x) * 4
            if dist <= r_outer:
                # Rounded badge background (#0F172A) with crisp teal border
                if dist > r_outer - max(1.2, size * 0.06):
                    r, g, b, a = 20, 184, 166, 255
                else:
                    r, g, b, a = 15, 23, 42, 255
                # Draw centered speech-waveform bars
                for bi, h_frac in enumerate(bars):
                    bx = start_x + bi * gap
                    half_h = (size * 0.34) * h_frac
                    if abs(x - bx) <= bar_w * 0.55 and abs(y - cy) <= half_h:
                        r, g, b, a = (45, 212, 191, 255) if bi == 2 else (226, 232, 240, 255)
                        break
            else:
                r, g, b, a = 0, 0, 0, 0
            buf[idx : idx + 4] = bytes((r, g, b, a))
    return bytes(buf)


for sz in (16, 32, 48, 128):
    write_png(OUT / f"icon{sz}.png", sz, sz, render_icon(sz))
print("Generated icons:", sorted(p.name for p in OUT.glob("*.png")))
