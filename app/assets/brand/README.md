# Agenta brand

**Agentic agenda, in one letter.** The lowercase **a** is a ring plus a stem. The ring is the agenda, and the amber node travelling round it is the agent. The ring is drawn as the node's trail: solid behind it, fading into a faint track just ahead of it. It reads as an orbit, as progress, and as "working on it" all at once. On the app icon, a 60-tick dial around the letter turns the tile into a clock face (time, schedule).

The wordmark is a geometric **agent** followed by that **a**. Everything is plain geometry, so nothing depends on a font.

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
- Icon tile: white `#FFFFFF → #EEF1F5`, flat blue a and amber node
- Agent node `#FFB01F`

To regenerate, edit `scripts/brand/generate.py` (for example `ORBIT` for the node's angle, size and gap, `TRAIL` for how the ring fades, and the `ticks` setting on each icon variant) and run:

```bash
scripts/brand/build.sh
```

This writes the SVGs, `Brand.tsx`, the PNGs and `AppIcon.icns`.
