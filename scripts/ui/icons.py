#!/usr/bin/env python3
"""Regenerate the icon block of app/src/theme.css (24px line icons rendered as CSS masks).

Paths follow the Lucide icon set (ISC licence). Each icon is applied to
`.side-icon[data-icon="name"]` and `.ui-icon[data-icon="name"]`.

Run: python3 scripts/ui/icons.py
"""
import os
import re
import urllib.parse

THEME = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "app", "src", "theme.css")

ICONS = {
    "inbox": '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
    "attention": '<circle cx="12" cy="12" r="9.5"/><path d="M12 7.5v5"/><path d="M12 16.2h.01"/>',
    "tasks": '<path d="m3.5 6.5 1.5 1.5 3-3"/><path d="m3.5 13 1.5 1.5 3-3"/><path d="M12 7h8.5"/><path d="M12 13.5h8.5"/><path d="M4 19.5h16.5"/>',
    "folder": '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
    "team": '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    "settings": '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
    "appearance": '<circle cx="12" cy="12" r="9.5"/><path d="M12 2.5a9.5 9.5 0 0 0 0 19z" fill="black" stroke="none"/>',
    "keyboard": '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6.5 9.5h.01M10 9.5h.01M14 9.5h.01M17.5 9.5h.01M6.5 14.5h.01M10 14.5h4M17.5 14.5h.01"/>',
    "schedule": '<circle cx="12" cy="12" r="9.5"/><path d="M12 7v5l3 2"/>',
    "limits": '<path d="M3 16a9 9 0 1 1 18 0M5 18h14M12 15l4-4"/><circle cx="12" cy="15" r=".8"/>',
    "today": '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
    "upcoming": '<rect x="3" y="4.5" width="18" height="17" rx="2.5"/><path d="M16 2.5v4"/><path d="M8 2.5v4"/><path d="M3 10h18"/><path d="M8 14.5h.01"/><path d="M12 14.5h.01"/><path d="M16 14.5h.01"/><path d="M8 18h.01"/><path d="M12 18h.01"/>',
    "agent": '<path d="M12 8V4H8"/><rect x="4" y="8" width="16" height="12" rx="2.5"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>',
    "routing": '<circle cx="6" cy="5.5" r="2.5"/><circle cx="18" cy="5.5" r="2.5"/><circle cx="12" cy="18.5" r="2.5"/><path d="M18 8v2a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V8"/><path d="M12 12v4"/>',
    "archive": '<rect x="2.5" y="3.5" width="19" height="5" rx="1.2"/><path d="M4.5 8.5V19a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V8.5"/><path d="M10 12.5h4"/>',
    "conversation": '<path d="M21 14.5a2.5 2.5 0 0 1-2.5 2.5H7.5L3 21V5.5A2.5 2.5 0 0 1 5.5 3h13A2.5 2.5 0 0 1 21 5.5z"/>',
    "sources": '<path d="M4 11a9 9 0 0 1 9 9"/><path d="M4 4a16 16 0 0 1 16 16"/><circle cx="5" cy="19" r="1.2"/>',
    "search": '<circle cx="11" cy="11" r="7.5"/><path d="m20.5 20.5-4.2-4.2"/>',
    "plus": '<path d="M12 5v14"/><path d="M5 12h14"/>',
    "refresh": '<path d="M3 12a9 9 0 0 1 15.5-6.2L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15.5 6.2L3 16"/><path d="M8 16H3v5"/>',
    "join": '<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><path d="m10 17 5-5-5-5"/><path d="M15 12H3"/>',
    "sparkle": '<path d="M12 3.5 13.8 9a2 2 0 0 0 1.2 1.2l5.5 1.8-5.5 1.8a2 2 0 0 0-1.2 1.2L12 20.5 10.2 15a2 2 0 0 0-1.2-1.2L3.5 12 9 10.2A2 2 0 0 0 10.2 9z"/>',
    "check": '<path d="M20 6 9 17l-5-5"/>',
    "space": '<rect x="3" y="3" width="7.5" height="7.5" rx="1.8"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.8"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.8"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.8"/>',
    "runtime": '<rect x="6" y="6" width="12" height="12" rx="2"/><rect x="9.5" y="9.5" width="5" height="5" rx="0.6"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>',
}


def data_uri(body):
    svg = ("<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' "
           f"stroke-width='1.85' stroke-linecap='round' stroke-linejoin='round'>{body}</svg>")
    svg = svg.replace('"', "'")
    return "url(\"data:image/svg+xml," + urllib.parse.quote(svg, safe=" '=:/,.-") + "\")"


lines = [f':is(.side-icon, .ui-icon)[data-icon="{name}"] {{ --icon: {data_uri(body)}; }}' for name, body in ICONS.items()]
lines.append(f":root {{ --icon-search: {data_uri(ICONS['search'])}; }}")
block = "/* ICONS:BEGIN (generated by scripts/ui/icons.py) */\n" + "\n".join(lines) + "\n/* ICONS:END */"
with open(THEME) as fh:
    css = fh.read()
css = re.sub(r"/\* ICONS:BEGIN.*?ICONS:END \*/", lambda _: block, css, flags=re.S)
with open(THEME, "w") as fh:
    fh.write(css)
print(f"wrote {len(ICONS)} icons to {os.path.relpath(THEME)}")
