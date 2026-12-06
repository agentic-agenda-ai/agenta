# Agenta brand

The lowercase **a** is made of a ring and a stem. The ring stands for the agenda: progress, and things coming back around. The warm node riding on the ring is the agent at work. A small gap is cut around the node so the ring stays continuous and does not read as an "i" with a dot.

The wordmark is a geometric **agent** followed by that **a**. Everything is drawn as plain geometry, so nothing depends on a font.

| File | Use |
| --- | --- |
| `AppIcon.icns` | macOS app icon (16 to 1024 px) for packaged builds |
| `icon.png`, `agenta-icon.svg` | 1024 px icon on Apple's grid (824 px squircle with a shadow). Electron uses `icon.png` for the Dock in unpackaged runs. |
| `icon-dark.png`, `agenta-icon-dark.svg` | Dark variant |
| `trayTemplate.png`, `trayTemplate@2x.png`, `menubar-template.svg` | Menu bar template image (black plus alpha) |
| `agenta-mark.svg`, `agenta-mark-white.svg` | Mark only |
| `agenta-wordmark(-dark).svg/png` | Wordmark for light and dark surfaces |

In the UI, use `AgentaMark` and `AgentaWordmark` from `app/src/components/Brand.tsx`. The letters follow `currentColor`; the **a** uses `--brand-blue` and the node uses `--brand-node`.

Colors:
- Brand blue `#0A6CFF` (on dark: `#3B9BFF`)
- Icon gradient `#3E9CFF → #0A5BE8 → #0640B8`
- Agent node `#FFB01F` (on the icon: `#FFC53D`)

To regenerate, edit `scripts/brand/generate.py` (for example the `ORBIT` knobs: node angle, node size, gap) and run:

```bash
scripts/brand/build.sh
```

This writes the SVGs, `Brand.tsx`, the PNGs and `AppIcon.icns`.
