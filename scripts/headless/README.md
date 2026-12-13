# Headless browser checks

Plain Node scripts that drive Chromium through playwright-core. Not part of `npm test`.

```bash
export PW_EXE="C:/Users/LTSoft/AppData/Local/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-win64/chrome-headless-shell.exe"
PWC="C:/Users/LTSoft/AppData/Local/npm-cache/_npx/9833c18b2d85bc59/node_modules/playwright-core"
node scripts/headless/e2e.cjs "$PWC" https://trace.42studio.fit
```

The second argument is the site (default `http://localhost:3300`, a local `npm run build` + `npm start`). Screenshots go to the system temp folder as `trace-*.png`.

| Script | Checks |
|---|---|
| `e2e.cjs` | Drawings stay on their candles after zoom and reload; the AI context (view line, newest drawing); Echoes; Agent Pen end to end through MCP (`get_view`, `draw`, `control_chart`, end link → 401) |
| `prepend.cjs` | Pen and AI marks stay on the same candles when 500 older candles are loaded (first series and DEMO/USD) |
| `voice.cjs` | Voice bar has the pen; drawing, the "talk about your drawing" prompt, pen toggles off (fakes a configured AI key; nothing reaches a provider) |
| `hud2.cjs` | Exchange→screen latency numbers (third argument: milliseconds to wait, default 12000) |
| `mob.cjs` | 390 px phone layout, no horizontal overflow |
| `echo.cjs` | Echoes overlay screenshot |
