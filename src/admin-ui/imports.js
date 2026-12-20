// Article failures outlive the last 25 runs. Article titles are untrusted text.
let historyVersion = 0;
const importKinds = {
  manual: 'Manual', scheduled: 'Scheduled', startup: 'Startup', retry: 'Retry', reimport: 'Re-import',
};
const importStages = {
  fetch: 'Could not fetch the article from Instapaper',
  parse: 'No usable article text',
  translate: 'Translation failed or returned incomplete text',
  narrate: 'Could not generate audio',
  save: 'Could not save the episode',
  spotify: 'Spotify needs attention in Episodes',
  approval: 'Waiting for Spotify approval in Episodes',
};

function historyElement(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function importAction(label, path, prompt) {
  const button = historyElement('button', label, 'btn btn-ghost btn-sm');
  button.type = 'button';
  button.addEventListener('click', () => {
    if (confirm(prompt)) triggerPipeline(path);
  });
  return button;
}

function renderRun(run) {
  const item = historyElement('li', '', 'history-row');
  const summary = historyElement('div', '', 'history-heading');
  const held = !run.problem && !run.found && (run.waiting || run.paused);
  const label = held ? 'Waiting or paused' : { completed: 'Completed', partial: 'Partial', failed: 'Failed' }[run.status];
  summary.append(historyElement('strong', importKinds[run.kind] + ' · ' + formatLogTimestamp(run.finishedAt)),
    historyElement('span', label, 'badge history-' + (held ? 'partial' : run.status)));
  const stats = [run.found + ' selected', run.imported + ' created', run.failed + ' failed'];
  const pending = run.issues.filter(issue => issue.stage === 'approval').length;
  const spotify = run.issues.filter(issue => issue.stage === 'spotify').length;
  if (pending) stats.push(pending + ' awaiting approval');
  if (spotify) stats.push(spotify + (spotify === 1 ? ' Spotify error' : ' Spotify errors'));
  item.append(summary, historyElement('p', run.problem || stats.join(' · '), 'history-stats'));
  const skipped = [];
  for (const [service, count] of Object.entries(run.providerDeferred || {})) {
    skipped.push(count + ' deferred by ' + providerNames[service]);
  }
  if (run.deferred) skipped.push(run.deferred + ' deferred by the per-run limit');
  if (run.waiting) skipped.push(run.waiting + ' waiting');
  if (run.paused) skipped.push(run.paused + ' paused');
  if (skipped.length) item.append(historyElement('p', 'Not attempted · ' + skipped.join(' · '), 'history-stats'));
  if (run.issues.length) {
    const details = historyElement('details');
    details.open = run.issues.length <= 3;
    details.append(historyElement('summary', 'Article details (' + run.issues.length + ')'));
    const issues = historyElement('ul');
    for (const issue of run.issues) {
      const row = historyElement('li');
      row.append(historyElement('span', issue.title || 'Bookmark ' + issue.bookmarkId),
        historyElement('div', importStages[issue.stage], 'form-help'));
      issues.append(row);
    }
    details.append(issues);
    item.append(details);
  }
  if (run.retryable) {
    const selection = run.retryable === 1 ? '1 failed article' : 'up to ' + run.retryable + ' failed articles';
    item.append(importAction('Retry failed articles (' + run.retryable + ')',
      '/api/imports/' + encodeURIComponent(run.id) + '/retry',
      'Retry ' + selection + ' now? This overrides waiting periods and pauses. Translation and narration may incur charges.'));
  }
  return item;
}

function renderFailure(article) {
  const row = historyElement('li', '', 'history-row');
  const info = historyElement('div');
  const title = article.title || 'Bookmark ' + article.bookmarkId;
  const paused = article.nextRetryAt === null;
  const status = paused ? 'Paused' : 'Waiting for an import on or after ' + formatLogTimestamp(article.nextRetryAt);
  const attempts = article.attempts + (article.attempts === 1 ? ' attempt' : ' attempts');
  const stats = historyElement('p', '', 'history-stats');
  stats.append(historyElement('span', status, paused ? 'failure-paused' : ''),
    historyElement('span', ' · ' + attempts + ' · ' + importStages[article.stage]));
  info.append(historyElement('strong', title), stats);
  const retry = importAction('Retry now', '/api/imports/articles/' + encodeURIComponent(article.bookmarkId) + '/retry',
    'Retry this article now? Translation and narration may incur charges.\n\n' + title);
  retry.setAttribute('aria-label', 'Retry now – ' + title);
  row.append(info, retry);
  return row;
}

function renderDeleted(ep) {
  const row = historyElement('li', '', 'history-row');
  const info = historyElement('div');
  info.append(historyElement('strong', ep.title),
    historyElement('p', [ep.source, formatLogTimestamp(ep.deletedAt)].filter(Boolean).join(' · '), 'history-stats'));
  row.append(info, importAction('Re-import', '/api/deleted/' + encodeURIComponent(ep.bookmarkId) + '/reimport',
    'Re-import “' + ep.title + '” from Instapaper? Translation and narration may incur charges. Spotify will stay unchanged.'));
  return row;
}

async function loadImports() {
  const version = ++historyVersion;
  const notice = document.getElementById('importNotice');
  try {
    const response = await apiFetch('/api/imports');
    if (!response.ok) throw new Error('Could not load import history.');
    const { runs, deleted, failures = [], providers = [] } = await response.json();
    if (version !== historyVersion) return;
    notice.textContent = '';
    document.getElementById('providerPanel').hidden = !providers.length;
    document.getElementById('providerList').replaceChildren(...providers.map(renderProvider));
    document.getElementById('failurePanel').hidden = failures.length === 0;
    document.getElementById('failureCount').textContent = '(' + failures.length + ')';
    document.getElementById('failureList').replaceChildren(...failures.map(renderFailure));
    document.getElementById('deletedPanel').hidden = deleted.length === 0;
    document.getElementById('deletedCount').textContent = '(' + deleted.length + ')';
    document.getElementById('deletedList').replaceChildren(...deleted.map(renderDeleted));
    document.getElementById('importHistory').replaceChildren(...(runs.length
      ? runs.map(renderRun) : [historyElement('li', 'Your next import will appear here.', 'history-stats')]));
    updateRunControls();
  } catch (error) {
    if (version === historyVersion && error.message !== 'auth') notice.textContent = 'Could not load import history. Reopen this tab to retry.';
  }
}

const providerNames = { instapaper: 'Instapaper', translation: 'Translation', openai: 'OpenAI-compatible TTS', 'edge-tts': 'Edge TTS' };
function renderProvider(pause) {
  const reasons = { credentials: 'Check credentials and permissions', quota: 'Quota exhausted', 'rate-limit': 'Rate limited', outage: 'Temporarily unavailable' };
  const row = historyElement('li', '', 'history-row');
  const info = historyElement('div');
  const name = providerNames[pause.service];
  info.append(historyElement('strong', name + ' · ' + reasons[pause.reason]),
    historyElement('p', (pause.deferred ? pause.deferred + ' deferred in the last affected batch. ' : '') +
      (pause.retryAt ? 'Next eligible check from ' + formatLogTimestamp(pause.retryAt) : 'Check the service to resume imports.'), 'form-help'));
  const button = historyElement('button', 'Check service', 'btn btn-ghost btn-sm');
  button.dataset.retryAt = String(Date.parse(pause.retryAt) || 0);
  button.addEventListener('click', async () => {
    if (!confirm('Test ' + name + ' with saved settings? This may incur a small charge. Success resumes eligible articles on the next import.')) return;
    button.dataset.checking = 'true';
    button.disabled = true;
    try {
      const r = await apiFetch('/api/providers/' + encodeURIComponent(pause.service) + '/check', { method: 'POST' });
      const data = await r.json();
      showToast(r.ok ? 'Service ready for the next import.' : data.error, r.ok ? 'success' : 'error');
    } catch {
      showToast('Could not check service.', 'error');
    } finally {
      delete button.dataset.checking;
      await loadImports();
    }
  });
  row.append(info, button);
  return row;
}
