# Golden artifact report

Synthetic Phase 1 report fixture. No real workspace files or paths are stored here.

## Local images

![Figure 1](./diagrams/fig1.png)

![Figure 2](./diagrams/fig2.png)

![Figure 1 SVG](./diagrams/fig1.svg)

![中文 空格](<./diagrams/图表 1.png>)

![Sibling PNG](../sibling.png)

![Sibling WebP](../sibling.webp)

<img src="./diagrams/fig1.png" width="480" alt="chart">

Inline HTML image: <img src="./diagrams/fig2.png" width="240" alt="Inline chart">

## Remote image privacy

![Remote](https://example.com/remote.png)

## Broken and out-of-scope images

![Missing](./diagrams/missing.png)

![Escape](../../../../etc/passwd.png)

## Links

[Run script](file:///fixture/worktree/diagnostics/golden-20261218/scripts/run.py)

[Manifest](./manifest.json)

[External guide](https://example.com/guide)

## Unsafe HTML

<img src="./diagrams/fig1.png" alt="unsafe" onerror="window.__goldenUnsafe = true">

<script>window.__goldenUnsafe = true</script>
