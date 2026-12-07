# Editreo

Editreo turns Claude into a video editor. Give it a raw talking-head clip (or a topic, for the faceless styles) and one line, and it produces a finished vertical 9:16 reel with picked takes, cut pauses, word-timed captions, motion graphics and sound effects. Every render runs on your own Windows or Mac computer, inside the Claude desktop app (Code tab), using your own Claude plan. Your videos are never uploaded.

Editreo is a paid product. The styles need an Editreo subscription key from [editreo.com](https://editreo.com) (3-day trial, then a monthly plan).

## How to use it

1. Send `/editreo:setup` once. It installs Node.js and any missing video tools.
2. Send `/editreo:activate ER-XXXX-XXXX-XXXX-XXXX` with the key from your welcome email.
3. Edit: `/editreo:neon-frame edit my-video.mp4`, or `/editreo:edit <style> <video>` for any style. `/editreo:styles` lists every style and whether your plan includes it.

Claude shows a plan and a preview board first, and renders only after you approve. You ask for changes in plain words.

When you approve the board, choose how to finish:

- **Render with Claude**: the finished MP4.
- **Render in your software**: Claude builds the edit inside Premiere Pro, After Effects or DaVinci Resolve on your computer (the app must be installed). Every layer is its own clip on its own track, at its exact time, with the original sounds at their exact levels.

You can also get the project file after a Claude render. Ask "export it for Premiere" (or After Effects, DaVinci). The export is checked frame by frame against the finished video before you get it. Styles built on Remotion export as one exact finished clip with its sound.

## What the plugin runs, sends and installs

We want you to know exactly what happens on your computer.

**Network requests**

- `https://api.editreo.com` (the Editreo license server, also reachable as `studio-seven-license.studioseven.workers.dev`):
  - activation and license checks send your Editreo key and a computer ID. The computer ID is a one-way SHA-256 hash of your computer name, user name, operating system and a random salt; it is used only so one key works on one computer;
  - `/v1/styles` returns the public list of styles (no data is sent);
  - when you use a style, the plugin downloads that style's pack (instructions, templates, fonts, sound effects and Python/JavaScript build scripts) after the license check, and keeps it in `~/.editreo/packs`. Packs refresh when a new version is published.
- `https://raw.githubusercontent.com/editreo/editreo` at session start, to read the latest plugin version number so Claude can tell you when an update is available.
- Nothing else. No analytics, no tracking, and no footage, transcripts or project files leave your computer.

**Code that runs**

- `bin/editreo`, a small Node.js command-line tool (readable source in this folder): `activate`, `status`, `list`, `doctor`, `link`, `export`, `logout` and the pack download. `export` renders your project's layers, writes a Premiere Pro / DaVinci Resolve timeline (XML), an After Effects script and a DaVinci script into your project folder, and with `--open` starts the app you chose on your computer. It sends nothing anywhere.
- The style packs' build scripts, which Claude runs in your own project folder to cut, caption, animate and render your video. Each pack script first checks that your Editreo license is valid.
- Hooks (see below), all in `scripts/`.

**Tools that `/editreo:setup` may install** (only those that are missing, and only after it tells you): FFmpeg, Node.js and Python (Windows: winget; Mac: Homebrew), the Python packages faster-whisper, onnxruntime, opencv-python-headless, scipy, numpy, pillow, fonttools, matplotlib, yt-dlp, edge-tts, kokoro-onnx, espeakng-loader and soundfile, a shared Remotion install with its headless Chrome in `~/.editreo/remotion`, and the HyperFrames CLI with its browser. Some styles download an AI voice model or a person cut-out model the first time they run.

**Hooks**

- `SessionStart` (`scripts/session-start.mjs`): prints one short status line for Claude: whether Editreo is activated, which video tools are missing, and whether a newer plugin version exists. It never blocks the session.
- `PreToolUse` on file writes and shell commands, and `UserPromptSubmit` (`scripts/guard-hooks.mjs`): protects the licensed style packs. It blocks only three things: saving text copied from a style pack into a skill, plugin, command, agent, memory or rules file; archiving or uploading the packs; and editing the downloaded packs by hand. Everything else passes, and if the hook itself fails it allows the action. It reads nothing outside your prompt, the tool call and the local packs, and sends nothing anywhere.

## Your data and removal

`editreo logout` removes your key and the downloaded packs from the computer. Uninstall the plugin from Plugins in the Claude app at any time; your videos stay where they are. Questions: support@editreo.com. Privacy policy: [app.editreo.com/privacy](https://app.editreo.com/privacy).

Copyright Editreo. All rights reserved. The styles are licensed through an Editreo subscription, not sold. Not affiliated with Anthropic.
