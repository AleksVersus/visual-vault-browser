# Visual Vault Browser (Obsidian plugin)

English | [Русский](README_RU.md)

A visual grid browser for folders in Obsidian, handy for managing images, references and other media assets. It never creates service files in your vault.

- **Plugin id:** `visual-vault-browser`
- **Version:** 1.1.3
- **Requires:** Obsidian 1.6.6+ (desktop)

![scr_](assets/screenshot.png)

## Features

- **Visual grid** — browse any vault folder as a tile grid; click a subfolder to open it, and use the `..` tile to go up a level or move items into the parent folder.
- **Previews** — image and video thumbnails, archive covers for `.cbz`/`.cbr` and type icons for other files.
- **Real-time sync** — tracks vault changes and keeps all open browser tabs up to date.
- **Smart tab reuse** — opens images, video, audio and PDF in the last media viewer tab; non-native files open with the OS default app, and notes/canvases open in a new tab.
- **Selection & keyboard** — click, Ctrl/Cmd-click or Shift-click to select; arrow keys move selection, Shift+arrows extend it, Enter opens the active folder or opens the active file with the OS default app (for a multi-selection, the last selected tile is used), Backspace goes up, Ctrl/Cmd+A selects all, Ctrl/Cmd+X / Ctrl/Cmd+V cut and paste. Delete or the hover trash button moves selected items to trash.
- **Drag & drop** — reorder tiles with custom per-folder order, move items onto folders or the `..` tile, or drag them to another browser tab, File Explorer, editor or canvas. Multi-selection is supported.
- **Context menu** — Rename, Delete, Show in system explorer, Copy Obsidian URL.
- **Sorting & layout** — Name / Date modified / Size / Custom sort and Compact / Normal / Large tiles per tab; large folders stay responsive.
- **Batch rename** — rename selected files by template with live preview, conflict checks and swap/cycle handling. Assign a hotkey to **Batch rename selected files**.

![vvb.mp4](assets/vvb.gif)

## Installation

### From Community Plugins

1. Open Settings → Community Plugins
2. Search for "Visual Folder Browser"
3. Click Install → Enable

### Manual Installation

1. Download `main.js`, `manifest.json`, `styles.css` and `versions.json` from the [latest release](https://github.com/AleksVersus/visual-vault-browser/releases)
2. Create a folder named `visual-vault-browser` in your vault's `.obsidian/plugins/` directory
3. Copy the downloaded files into the folder
4. Reload Obsidian and enable the plugin

## Usage

Open the browser from the ribbon grid icon, the command palette (**Open vault browser** / **Open vault browser for current folder**) or a folder's context menu (**Open visual vault browser**).

## Development

Requires Node.js 18+.

```powershell
npm install
npm run typecheck   # TypeScript check
npm run build       # production build to dist/, release assets to build/, deploy into .obsidian/plugins/visual-vault-browser/
npm run deploy      # copy the current build into the dev vault only
npm run release     # collect release assets into build/ from the current dist/main.js
npm run dev         # watch build into dist/ (no deploy/release)
```

After `npm run build`, enable **Visual Vault Browser** in Obsidian's Community plugins settings. `dist/`, `build/` and the local deploy folder are git-ignored.

### Release assets

`npm run build` collects the release files in `build/`: `main.js`, `manifest.json`, `styles.css` and `versions.json`. Attach those files to a GitHub release. `versions.json` maps the plugin version to the minimum Obsidian version (`1.6.6`).

### Tools

Developed with DeepSeek V4.1 Flash 1214 free in OpenCode.

## Support the project

The project needs more human involvement. You can submit Issues or Pull Requests to improve the browser's functionality.

If you like the plugin, you can thank me with a donation at:

- [patreon.com](https://www.patreon.com/c/aleksversus)
- [boosty.to](https://boosty.to/aleksversus/donate)
- [donationalerts.com](https://www.donationalerts.com/r/aleksversus)
