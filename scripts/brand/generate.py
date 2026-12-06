#!/usr/bin/env python3
"""Generate the Agenta brand assets (the "Orbit" a).

The lowercase a is a ring (the agenda: progress, things coming round again) with
a stem; a warm node riding the ring is the agent at work. The wordmark is a
geometric "agent" followed by that a. Everything is plain geometry, so nothing
depends on a font.

Glyph units: baseline y=0, x-height y=-100, stroke width s.

Outputs:
  app/assets/brand/*.svg            source artwork
  app/src/components/Brand.tsx      inline React mark/wordmark (theme-aware)
  scripts/brand/.render-jobs.json   PNG jobs for render.cjs (see build.sh)

Run with any Python 3 (stdlib only): python3 scripts/brand/generate.py
"""
import json
import math
import os
import re

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "..", ".."))
ASSETS = os.path.join(REPO, "app", "assets", "brand")
TSX = os.path.join(REPO, "app", "src", "components", "Brand.tsx")

# ------------------------------------------------------------------ palette
BLUE = "#0A6CFF"        # mark on light surfaces
BLUE_DARK = "#3B9BFF"   # mark on dark surfaces
NODE = "#FFB01F"        # agent node on light/dark surfaces
INK = "#1D1D1F"
INK_DARK = "#F5F5F7"

# ------------------------------------------------------------------ geometry knobs
OS = 1.6                                   # optical overshoot of round forms
ORBIT = dict(node_angle=152, node_r=0.70, halo=0.24)   # node position/size, gap around it
TRAIL = dict(sweep=318, fade=0.30, floor=0.10, segments=120)   # trail length, share of it that fades in, track alpha
WORD_STROKE = 17
ICON_STROKE = 23
ICON_SCALE = 3.95


def f(v):
    return f"{v:.2f}".rstrip("0").rstrip(".")


def pt(cx, cy, r, deg):
    a = math.radians(deg)
    return cx + r * math.cos(a), cy + r * math.sin(a)


def squircle(x, y, size, n=5.0, steps=240):
    a = size / 2
    cx, cy = x + a, y + a
    pts = []
    for i in range(steps):
        t = 2 * math.pi * i / steps
        c, s = math.cos(t), math.sin(t)
        pts.append(f"{f(cx + a * math.copysign(abs(c) ** (2 / n), c))},"
                   f"{f(cy + a * math.copysign(abs(s) ** (2 / n), s))}")
    return "M" + " L".join(pts) + " Z"


def stroke(d, s, color):
    return (f'<path d="{d}" fill="none" stroke="{color}" stroke-width="{f(s)}" '
            f'stroke-linecap="butt" stroke-linejoin="round"/>')


def ring(cx, cy, r, s, color):
    return f'<circle cx="{f(cx)}" cy="{f(cy)}" r="{f(r)}" fill="none" stroke="{color}" stroke-width="{f(s)}"/>'


# ------------------------------------------------------------------ letters
def letter_a(x, s, c):
    r = (100 - s) / 2 + OS
    cx, cy = x + 50, -50
    return ring(cx, cy, r, s, c) + stroke(f"M{f(cx + r)},-100 V0", s, c), 100


def letter_g(x, s, c):
    r = (100 - s) / 2 + OS
    cx, cy = x + 50, -50
    sx, ty = cx + r, 12
    ex, ey = pt(cx, ty, r, 155)
    tail = f"M{f(sx)},-100 V{ty} A{f(r)},{f(r)} 0 0 1 {f(ex)},{f(ey)}"
    return ring(cx, cy, r, s, c) + stroke(tail, s, c), 100


def letter_e(x, s, c):
    r = (100 - s) / 2 + OS
    cx, cy = x + 50, -50
    x0, y0 = pt(cx, cy, r, 0)
    x1, y1 = pt(cx, cy, r, 42)
    # separate strokes so neither cap pokes outside the ring
    bar = f"M{f(cx - r)},{f(cy)} H{f(x0 + s / 2 - 0.6)}"
    bowl = f"M{f(x0)},{f(y0)} A{f(r)},{f(r)} 0 1 0 {f(x1)},{f(y1)}"
    return stroke(bar, s, c) + stroke(bowl, s, c), 100


def letter_n(x, s, c):
    x0 = x + s / 2
    r = (100 - s) / 2 - 1
    x1 = x0 + 2 * r
    cy = -100 + s / 2 + r - OS
    arch = f"M{f(x0)},{f(cy)} A{f(r)},{f(r)} 0 0 1 {f(x1)},{f(cy)} V0"
    return stroke(f"M{f(x0)},-100 V0", s, c) + stroke(arch, s, c), x1 + s / 2 - x


def letter_t(x, s, c):
    sx, r = x + 26, 28
    stem = f"M{f(sx)},-128 V{f(-s / 2 - r)} A{r},{r} 0 0 0 {f(sx + r)},{f(-s / 2)} H{f(sx + r + 12)}"
    bar = f"M{f(x)},{f(-100 + s / 2)} H{f(sx + 34)}"
    return stroke(stem, s, c) + stroke(bar, s, c), sx + 34 - x


def arc_d(cx, cy, r, a0, a1):
    """Clockwise arc path from angle a0 to a1 (degrees)."""
    x0, y0 = pt(cx, cy, r, a0)
    x1, y1 = pt(cx, cy, r, a1)
    return f"M{f(x0)},{f(y0)} A{f(r)},{f(r)} 0 {1 if a1 - a0 > 180 else 0} 1 {f(x1)},{f(y1)}"


def orbit_a(x, s, color, node, mask_id, segments=None):
    """The Agenta a. The agent node travels clockwise round the agenda ring and the ring
    is its trail: solid right behind the node, fading to a faint track ahead of it.
    The stem stays solid. The fade is a luminance mask, so it works on any background."""
    r = (100 - s) / 2 + OS
    cx, cy = x + 50, -50
    na = ORBIT["node_angle"]
    nr, halo = s * ORBIT["node_r"], s * ORBIT["halo"]
    dx, dy = pt(cx, cy, r, na)
    n = segments or TRAIL["segments"]
    sweep, floor, fade = TRAIL["sweep"], TRAIL["floor"], TRAIL["fade"]
    w = f(s + 2)
    box = f'x="{f(x - 50)}" y="-200" width="300" height="300"'

    def grey(alpha):
        v = round(255 * alpha)
        return f"rgb({v},{v},{v})"

    m = f'<rect {box} fill="#000"/>'
    m += f'<circle cx="{f(cx)}" cy="{f(cy)}" r="{f(r)}" fill="none" stroke="{grey(floor)}" stroke-width="{w}"/>'
    a0 = na - sweep
    step = sweep / n
    for i in range(n):
        t = min(1.0, (i + 1) / n / fade)
        alpha = floor + (1 - floor) * t * t * (3 - 2 * t)      # smoothstep: tail fades in, then solid
        m += (f'<path d="{arc_d(cx, cy, r, a0 + i * step, min(na, a0 + (i + 1) * step + 1.2))}" fill="none" '
              f'stroke="{grey(alpha)}" stroke-width="{w}"/>')
    m += f'<circle cx="{f(dx)}" cy="{f(dy)}" r="{f(nr + halo)}" fill="#000"/>'
    out = f'<mask id="{mask_id}" maskUnits="userSpaceOnUse" {box}>{m}</mask>'
    out += f'<g mask="url(#{mask_id})">' + ring(cx, cy, r, s, color) + "</g>"
    out += stroke(f"M{f(cx + r)},-100 V0", s, color)
    out += f'<circle cx="{f(dx)}" cy="{f(dy)}" r="{f(nr)}" fill="{node}"/>'
    return out, 100


# ------------------------------------------------------------------ compositions
def wordmark_body(ink, blue, node, mask_id, s=WORD_STROKE, segments=None):
    parts, x = [], 0
    # optical spacing after a, g, e, n, t
    for fn, gap in ((letter_a, 17), (letter_g, 16), (letter_e, 15), (letter_n, 18), (letter_t, 26)):
        g, w = fn(x, s, ink)
        parts.append(g)
        x += w + gap
    g, w = orbit_a(x, s, blue, node, mask_id, segments)
    parts.append(g)
    x += w
    pad = 4
    # t ascender reaches -128, g descender about +65
    box = (-pad, -128 - pad, x + 2 * pad, 128 + 66 + 2 * pad)
    return "".join(parts), box


def wordmark_svg(dark=False):
    body, (bx, by, bw, bh) = wordmark_body(INK_DARK if dark else INK, BLUE_DARK if dark else BLUE, NODE, "agenta-node-cut")
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{f(bx)} {f(by)} {f(bw)} {f(bh)}" '
            f'width="{f(bw * 2)}" height="{f(bh * 2)}">\n{body}\n</svg>\n'), bw / bh


def mark_svg(color, node, s=WORD_STROKE):
    glyph, w = orbit_a(0, s, color, node, "agenta-node-cut")
    pad = 6
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{-pad} {-100 - pad} {w + 2 * pad} {100 + 2 * pad}" '
            f'width="{(w + 2 * pad) * 4}" height="{(100 + 2 * pad) * 4}">\n{glyph}\n</svg>\n')


def template_svg(s=22):
    """macOS menu bar template image: black + alpha only, 18pt canvas."""
    glyph, w = orbit_a(0, s, "#000", "#000", "agenta-node-cut")
    k = 14 / 100
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 18 18" width="18" height="18">\n'
            f'<g transform="translate({f((18 - w * k) / 2)},{f(9 + 50 * k)}) scale({k})">{glyph}</g>\n</svg>\n')


ICON_VARIANTS = {
    # Flat white tile with the blue a and amber node. Keys: bg = tile gradient stops; ring = glyph
    # colour (or gradient stops); node = node colour(s); orbit = faint rings (colour, opacity);
    # edge = hairline around the tile; shadow* = glyph lift; stroke/scale = glyph weight and size.
    "default": dict(bg=("#FFFFFF", "#F8F9FB", "#EEF1F5"), ring=(BLUE,), node=(NODE,), hl=0.0,
                    orbit=(BLUE, 0.0), edge=("#000000", 0.05), shadow="#000000", shadow_o=0.0,
                    stroke=20, scale=3.75, ticks=("#0A1F44", 0.18, 0.08)),
    "dark": dict(bg=("#34343A", "#1F1F23", "#111113"), ring=(BLUE_DARK,), node=(NODE,), hl=0.08,
                 orbit=("#FFFFFF", 0.0), edge=("#FFFFFF", 0.10), shadow="#000000", shadow_o=0.0,
                 stroke=20, scale=3.75, ticks=("#FFFFFF", 0.22, 0.09)),
}


def stops(colors):
    n = max(1, len(colors) - 1)
    return "".join(f'<stop offset="{f(i / n)}" stop-color="{c}"/>' for i, c in enumerate(colors))


def icon_svg(variant="default"):
    """1024 macOS icon on Apple's grid: 824pt squircle, drop shadow, transparent margin."""
    v = ICON_VARIANTS[variant]
    pad = (1024 - 824) / 2
    sq = squircle(pad, pad, 824)
    ring_fill = "url(#glyph)" if len(v["ring"]) > 1 else v["ring"][0]
    scale = v.get("scale", ICON_SCALE)
    glyph, w = orbit_a(0, v.get("stroke", ICON_STROKE), ring_fill, "url(#node)", "agenta-node-cut")
    tx = 512 - (w * scale) / 2 + 4      # +4: the node weighs the left side
    ty = 512 + 50 * scale
    ocx, ocy = tx + 50 * scale, ty - 50 * scale
    oc, oo = v["orbit"]
    orbits = "".join(
        f'<circle cx="{f(ocx)}" cy="{f(ocy)}" r="{rad}" fill="none" stroke="{oc}" '
        f'stroke-opacity="{f(oo * k)}" stroke-width="3"/>'
        for rad, k in ((300, 1.0), (440, 0.75), (580, 0.5))) if oo else ""
    lift = ' filter="url(#lift)"' if v["shadow_o"] else ""
    # agenda dial: 60 minute ticks round the letter, every fifth one longer
    ticks = ""
    if v.get("ticks"):
        tc, major_o, minor_o = v["ticks"]
        for i in range(60):
            big = i % 5 == 0
            r0, r1 = (316, 346) if big else (330, 342)
            x0, y0 = pt(ocx, ocy, r0, i * 6)
            x1, y1 = pt(ocx, ocy, r1, i * 6)
            ticks += (f'<line x1="{f(x0)}" y1="{f(y0)}" x2="{f(x1)}" y2="{f(y1)}" stroke="{tc}" '
                      f'stroke-opacity="{major_o if big else minor_o}" stroke-width="{7 if big else 4}" stroke-linecap="round"/>')
    ec, eo = v["edge"]
    return f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
<defs>
<linearGradient id="bg" x1="0.2" y1="0" x2="0.8" y2="1">{stops(v["bg"])}</linearGradient>
<linearGradient id="glyph" gradientUnits="userSpaceOnUse" x1="0" y1="-100" x2="0" y2="0">{stops(v["ring"])}</linearGradient>
<radialGradient id="hl" cx="0.3" cy="0.18" r="0.75">
  <stop offset="0" stop-color="#FFFFFF" stop-opacity="{v['hl']}"/><stop offset="1" stop-color="#FFFFFF" stop-opacity="0"/>
</radialGradient>
<radialGradient id="node" cx="0.35" cy="0.3" r="0.8">{stops(v["node"])}</radialGradient>
<filter id="lift" x="-30%" y="-30%" width="160%" height="160%">
  <feDropShadow dx="0" dy="2.2" stdDeviation="2.6" flood-color="{v['shadow']}" flood-opacity="{v['shadow_o']}"/>
</filter>
<filter id="shadow" x="-20%" y="-20%" width="140%" height="140%">
  <feDropShadow dx="0" dy="10" stdDeviation="12" flood-color="#000" flood-opacity="0.24"/>
</filter>
<clipPath id="clip"><path d="{sq}"/></clipPath>
</defs>
<g filter="url(#shadow)"><path d="{sq}" fill="url(#bg)"/></g>
<g clip-path="url(#clip)"><rect width="1024" height="1024" fill="url(#hl)"/>{orbits}{ticks}
<path d="{sq}" fill="none" stroke="{ec}" stroke-opacity="{eo}" stroke-width="4"/></g>
<g transform="translate({f(tx)},{f(ty)}) scale({scale})"{lift}>{glyph}</g>
</svg>
"""


# ------------------------------------------------------------------ React component
def jsx(svg_body):
    out = re.sub(r'\s([a-z]+)-([a-z])([a-z]*)=', lambda m: f" {m.group(1)}{m.group(2).upper()}{m.group(3)}=", svg_body)
    out = out.replace('id="__MASK__"', "id={maskId}").replace('mask="url(#__MASK__)"', "mask={`url(#${maskId})`}")
    return out


def brand_tsx():
    # UI sizes are small, so fewer trail segments keep the component light
    word, (bx, by, bw, bh) = wordmark_body("currentColor", "var(--brand-blue)", "var(--brand-node)", "__MASK__", segments=40)
    mark, mw = orbit_a(0, WORD_STROKE, "var(--brand-blue)", "var(--brand-node)", "__MASK__", segments=40)
    pad = 6
    return f"""// Generated by scripts/brand/generate.py. Do not edit by hand.
import {{ useId, type SVGProps }} from "react";

type BrandProps = Omit<SVGProps<SVGSVGElement>, "viewBox" | "children">;

function useMaskId() {{
  return `agenta-node-${{useId().replace(/[^a-zA-Z0-9_-]/g, "")}}`;
}}

/** The Agenta "a": the agenda ring with the agent node. Colors follow --brand-blue / --brand-node. */
export function AgentaMark(props: BrandProps) {{
  const maskId = useMaskId();
  return (
    <svg viewBox="{-pad} {-100 - pad} {mw + 2 * pad} {100 + 2 * pad}" role="img" aria-label="Agenta" {{...props}}>
      {jsx(mark)}
    </svg>
  );
}}

/** "agent" + the Agenta a. The letters use currentColor. */
export function AgentaWordmark(props: BrandProps) {{
  const maskId = useMaskId();
  return (
    <svg viewBox="{f(bx)} {f(by)} {f(bw)} {f(bh)}" role="img" aria-label="Agenta" {{...props}}>
      {jsx(word)}
    </svg>
  );
}}
"""


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as fh:
        fh.write(text)


if __name__ == "__main__":
    jobs = []

    def job(svg, png, w, h):
        jobs.append(dict(svg=os.path.join(ASSETS, svg), png=os.path.join(ASSETS, png), width=int(round(w)), height=int(round(h))))

    write(f"{ASSETS}/agenta-icon.svg", icon_svg("default"))
    write(f"{ASSETS}/agenta-icon-dark.svg", icon_svg("dark"))
    job("agenta-icon.svg", "icon.png", 1024, 1024)
    job("agenta-icon-dark.svg", "icon-dark.png", 1024, 1024)
    for pt_ in (16, 32, 128, 256, 512):
        for scale in (1, 2):
            job("agenta-icon.svg", f"AppIcon.iconset/icon_{pt_}x{pt_}{'' if scale == 1 else '@2x'}.png", pt_ * scale, pt_ * scale)

    write(f"{ASSETS}/agenta-mark.svg", mark_svg(BLUE, NODE))
    write(f"{ASSETS}/agenta-mark-white.svg", mark_svg("#FFFFFF", NODE))
    write(f"{ASSETS}/menubar-template.svg", template_svg())
    job("menubar-template.svg", "trayTemplate.png", 18, 18)
    job("menubar-template.svg", "trayTemplate@2x.png", 36, 36)

    for dark in (False, True):
        svg, ratio = wordmark_svg(dark)
        name = "agenta-wordmark-dark" if dark else "agenta-wordmark"
        write(f"{ASSETS}/{name}.svg", svg)
        job(f"{name}.svg", f"{name}.png", 240 * ratio, 240)

    write(TSX, brand_tsx())
    write(os.path.join(HERE, ".render-jobs.json"), json.dumps(jobs, indent=1))
    print(f"wrote {ASSETS} and {os.path.relpath(TSX, REPO)}; {len(jobs)} PNG jobs")
