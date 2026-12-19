export function renderLandingPage(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<link rel="icon" href="data:,">
<title>Instapod</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Newsreader:opsz,wght@6..72,400;6..72,500&display=swap" rel="stylesheet">
<style>
:root {
  --bg: #f6f4ef;
  --surface: #ffffff;
  --surface2: #efece5;
  --border: #e3ded4;
  --border-strong: #ccc5b7;
  --text: #191917;
  --text2: #5f5d57;
  --accent: #1f4e43;
  --accent-hover: #173d34;
  --accent-fg: #f7f5f0;
  --focus: rgba(31, 78, 67, 0.32);
  --font: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  --font-display: 'Newsreader', Georgia, 'Times New Roman', serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #131412;
    --surface: #1b1d1a;
    --surface2: #242722;
    --border: #2c2f2a;
    --border-strong: #3d413a;
    --text: #eae8e2;
    --text2: #9d9b93;
    --accent: #74a38f;
    --accent-hover: #84b39f;
    --accent-fg: #0f1412;
    --focus: rgba(116, 163, 143, 0.38);
  }
}
* { box-sizing: border-box; margin: 0; padding: 0; }
body {
  font-family: var(--font);
  background: var(--bg);
  color: var(--text);
  min-height: 100vh;
  min-height: 100svh;
  -webkit-font-smoothing: antialiased;
}
.page {
  min-height: 100vh;
  min-height: 100svh;
  display: grid;
  grid-template-rows: auto 1fr;
}
.topbar {
  width: min(100%, 980px);
  margin: 0 auto;
  padding: 24px 20px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  border-bottom: 1px solid var(--border);
}
.brand {
  color: var(--text);
  font-family: var(--font-display);
  font-size: 1.35rem;
  font-weight: 500;
  letter-spacing: -0.02em;
  text-decoration: none;
}
.github-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  min-height: 36px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  color: var(--text2);
  text-decoration: none;
  white-space: nowrap;
  transition: border-color 160ms ease, background-color 160ms ease, color 160ms ease;
}
.github-badge:hover {
  background: var(--surface2);
  border-color: var(--border-strong);
  color: var(--text);
}
.github-icon {
  width: 16px;
  height: 16px;
  flex: 0 0 auto;
}
.main {
  width: min(100%, 980px);
  margin: 0 auto;
  padding: 72px 20px 96px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.intro {
  width: min(100%, 640px);
  text-align: center;
}
h1 {
  font-family: var(--font-display);
  font-size: clamp(2.6rem, 6vw, 4.35rem);
  line-height: 1.02;
  letter-spacing: -0.03em;
  font-weight: 400;
  margin-bottom: 22px;
}
.summary {
  color: var(--text2);
  font-size: 1.08rem;
  line-height: 1.6;
  margin: 0 auto;
  max-width: 52ch;
}
.actions {
  margin-top: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.primary-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 148px;
  min-height: 44px;
  padding: 0 22px;
  border-radius: 8px;
  background: var(--accent);
  color: var(--accent-fg);
  font-size: 0.92rem;
  font-weight: 500;
  text-decoration: none;
  transition: background-color 160ms ease, transform 160ms cubic-bezier(0.22, 1, 0.36, 1);
}
.primary-action:hover {
  background: var(--accent-hover);
  transform: translateY(-1px);
}
.primary-action:active {
  transform: translateY(0);
}
a:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 3px;
}
@media (max-width: 560px) {
  .topbar {
    padding: 18px 16px;
  }
  .main {
    padding: 56px 16px 80px;
    align-items: start;
  }
  .intro {
    text-align: left;
  }
  .summary {
    margin: 0;
    font-size: 1rem;
    line-height: 1.55;
  }
  .actions {
    justify-content: flex-start;
  }
}
@media (prefers-reduced-motion: reduce) {
  .github-badge, .primary-action { transition: none; }
  .primary-action:hover { transform: none; }
}
</style>
</head>
<body>
<div class="page">
  <nav class="topbar" aria-label="Primary">
    <a class="brand" href="/" aria-label="Instapod home">Instapod</a>
    <a class="github-badge" href="https://github.com/jnordlund/instapod" target="_blank" rel="noreferrer" aria-label="GitHub repository" title="GitHub repository">
      <svg class="github-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <path fill="currentColor" d="M8 0C3.58 0 0 3.67 0 8.2c0 3.62 2.29 6.69 5.47 7.78.4.08.55-.18.55-.4 0-.2-.01-.86-.01-1.56-2.01.38-2.53-.5-2.69-.96-.09-.24-.48-.96-.82-1.15-.28-.16-.68-.55-.01-.56.63-.01 1.08.59 1.23.84.72 1.24 1.87.89 2.33.68.07-.53.28-.89.51-1.1-1.78-.21-3.64-.91-3.64-4.05 0-.9.31-1.63.82-2.2-.08-.21-.36-1.04.08-2.17 0 0 .67-.22 2.2.84A7.43 7.43 0 0 1 8 3.91c.68 0 1.36.09 2 .28 1.53-1.06 2.2-.84 2.2-.84.44 1.13.16 1.96.08 2.17.51.57.82 1.3.82 2.2 0 3.15-1.87 3.84-3.65 4.05.29.26.54.76.54 1.53 0 1.1-.01 1.99-.01 2.27 0 .22.15.48.55.4A8.16 8.16 0 0 0 16 8.2C16 3.67 12.42 0 8 0Z"/>
      </svg>
    </a>
  </nav>
  <main class="main">
    <section class="intro" aria-labelledby="landing-title">
      <h1 id="landing-title">Your private article-to-audio workspace.</h1>
      <p class="summary">Instapod turns saved Instapaper reads into translated audio episodes and a private podcast feed.</p>
      <div class="actions">
        <a class="primary-action" href="/admin">Open admin</a>
      </div>
    </section>
  </main>
</div>
</body>
</html>`;
}
