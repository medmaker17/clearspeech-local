#!/usr/bin/env python3
"""Generate anti-aliased Warm Studio Charcoal & Amber PNG icons (16, 32, 48, 128)."""
import math
import struct
import zlib
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "public" / "icons"
OUT.mkdir(parents=True, exist_ok=True)


def write_png(path: Path, width: int, height: int, rgba: bytes) -> None:
    def chunk(tag: bytes, data: bytes) -> bytes:
        return (
            struct.pack("!I", len(data))
            + tag
            + data
            + struct.pack("!I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    raw = b"".join(b"\x00" + rgba[y * width * 4 : (y + 1) * width * 4] for y in range(height))
    ihdr = struct.pack("!IIBBBBB", width, height, 8, 6, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")
    path.write_bytes(png)


def sd_rounded_box(px: float, py: float, half_w: float, half_h: float, r: float) -> float:
    qx = abs(px) - half_w + r
    qy = abs(py) - half_h + r
    return math.hypot(max(qx, 0.0), max(qy, 0.0)) + min(max(qx, qy), 0.0) - r


def sd_capsule(px: float, py: float, bx: float, half_h: float, rad: float) -> float:
    dy = max(0.0, abs(py) - max(0.0, half_h - rad))
    return math.hypot(px - bx, dy) - rad


def blend(bg: tuple[int, int, int], fg: tuple[int, int, int], cov: float) -> tuple[int, int, int]:
    c = max(0.0, min(1.0, cov))
    return (
        int(round(bg[0] * (1.0 - c) + fg[0] * c)),
        int(round(bg[1] * (1.0 - c) + fg[1] * c)),
        int(round(bg[2] * (1.0 - c) + fg[2] * c)),
    )


def render_icon(size: int) -> bytes:
    buf = bytearray(size * size * 4)
    cx = (size - 1) / 2.0
    cy = (size - 1) / 2.0
    half_box = size * 0.44
    corner_r = size * 0.22
    border_w = max(1.0, size * 0.055)

    bars = [0.30, 0.56, 0.86, 0.56, 0.30]
    gap = size * 0.145
    bar_rad = max(0.85, size * 0.044)
    start_x = -(len(bars) - 1) * gap / 2.0

    bg_col = (27, 25, 22)        # #1b1916 Warm Studio Charcoal
    border_col = (226, 160, 63)  # #e2a03f Warm Amber rim
    amber = (226, 160, 63)       # #e2a03f
    cream = (242, 237, 228)      # #f2ede4
    green = (76, 195, 138)       # #4cc38a

    for y in range(size):
        for x in range(size):
            px = x - cx
            py = y - cy
            d_box = sd_rounded_box(px, py, half_box, half_box, corner_r)
            alpha_cov = max(0.0, min(1.0, 0.65 - d_box))
            idx = (y * size + x) * 4
            if alpha_cov <= 0.0:
                buf[idx : idx + 4] = b"\x00\x00\x00\x00"
                continue

            # Subtle border ring
            rim_cov = max(0.0, min(1.0, (d_box + border_w) * 1.1))
            col = blend(bg_col, border_col, rim_cov * 0.65)

            for bi, h_frac in enumerate(bars):
                bx = start_x + bi * gap
                half_h = (size * 0.30) * h_frac
                d_bar = sd_capsule(px, py, bx, half_h, bar_rad)
                bar_cov = max(0.0, min(1.0, 0.65 - d_bar))
                if bar_cov > 0.0:
                    fg = amber if bi == 2 else (green if bi in (0, 4) else cream)
                    col = blend(col, fg, bar_cov)

            buf[idx : idx + 4] = bytes((col[0], col[1], col[2], int(round(alpha_cov * 255))))
    return bytes(buf)


for sz in (16, 32, 48, 128):
    write_png(OUT / f"icon{sz}.png", sz, sz, render_icon(sz))
print("Generated icons:", sorted(p.name for p in OUT.glob("*.png")))
