# capture-basic

Records the screen, or one window, for some seconds and attaches the clip to a task. It is generic screen capture: it knows nothing about a game or an editor. It is not installed by default.

```
kim pack add <source of capture-basic>
kim capture-basic record <task> --seconds 15
```

- Needs `ffmpeg` with `libx264`. Without `ffmpeg` it stops before recording, prints `ffmpeg-missing` and how to install it, and attaches nothing.
- `--window <title>` records one window, on Windows only. macOS records the first screen (the terminal needs the screen recording permission); Linux records the X display.
- The value `ffmpeg` names another executable.

A tool of your own needs no pack: make a file of an allowed type, then run `kim media attach <task> <file> --title <text> --by <name>`.
