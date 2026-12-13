# Agenta 展示页

纯静态单页，不依赖构建工具、Web 字体或 CDN，可以直接用浏览器打开 `index.html`。

| 文件 | 作用 |
| --- | --- |
| `index.html` | 页面结构，中英文内容并排写在 `<span lang="zh">` 和 `<span lang="en">` 中 |
| `styles.css` | 样式，跟随系统深浅色，断点为 1020px 和 680px |
| `main.js` | 语言切换（`?lang=en`、本地记忆、浏览器语言）、复制命令、统一设置仓库地址 |
| `assets/` | 从 `app/assets/brand` 复制的标志 |
| `capture.cjs` | 用仓库里的 Electron 离屏渲染并截图，输出到 `preview/`（已忽略，不提交） |

## 发布前要改的地方

1. 仓库地址：修改 `main.js` 顶部的 `REPO`，或在 `<html>` 上加 `data-repo="https://github.com/…"`。所有 GitHub 按钮都会跟着更新。
2. 许可证：仓库根目录还没有 `LICENSE`。确定许可证后，在页脚补上许可证名称。

## 本地预览与截图

```bash
open \
  site/index.html
env \
  -u ELECTRON_RUN_AS_NODE \
  app/node_modules/.bin/electron \
  site/capture.cjs
```

## 部署到 GitHub Pages

在仓库设置中把 Pages 源设为 GitHub Actions，用 `actions/upload-pages-artifact` 上传 `site/` 目录即可，不需要构建步骤。
