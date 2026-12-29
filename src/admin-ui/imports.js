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
  spotify: 'Spotify error',
  approval: 'Spotify upload awaiting approval',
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

// A historical issue can already be resolved or its episode deleted. Navigate
// to the current controls without opening a retry or discarding an active edit.
function reviewImportEpisode(bookmarkId) {
  const row = document.getElementById('episode-' + encodeURIComponent(bookmarkId));
  if (!row) {
    showToast('This episode is unavailable in the current library.', 'error');
    return;
  }
  switchTab('episodes', false);
  if (row.hidden) clearEpisodeFilters();
  const control = row.querySelector('.episode-review') || row.querySelector('.episode-play');
  control.focus({ preventScroll: true });
  row.scrollIntoView({ block: 'center' });
}

function renderRun(run, latest = false) {
  const item = latest ? historyElement('section', '', 'card latest-run') : historyElement('li', '', 'history-row');
  const summary = historyElement('div', '', 'history-heading');
  const held = !run.problem && !run.found && (run.waiting || run.paused);
  const label = held ? 'Waiting or paused' : { completed: 'Completed', partial: 'Partial', failed: 'Failed' }[run.status];
  const when = importKinds[run.kind] + ' · ' + formatLogTimestamp(run.finishedAt);
  summary.append(latest ? historyElement('h2', 'Latest import') : historyElement('strong', when),
    historyElement('span', label, 'badge history-' + (held ? 'partial' : run.status)));
  item.append(summary);
  if (latest) {
    item.setAttribute('aria-label', 'Latest import');
    item.append(historyElement('p', when, 'history-stats'));
  }

  const stats = [];
  if (run.problem) {
    stats.push(run.problem);
  } else if (held) {
    stats.push('No articles were ready to import.');
  } else if (!run.found && run.status === 'completed') {
    stats.push(run.kind === 'retry' ? 'No articles left to retry.' : 'No new articles to import.');
  } else if (latest) {
    const counts = historyElement('dl', '', 'run-counts');
    for (const [name, count] of [['Selected', run.found], ['Created locally', run.imported], ['Failed', run.failed]]) {
      const field = historyElement('div');
      field.append(historyElement('dt', name), historyElement('dd', String(count)));
      counts.append(field);
    }
    item.append(counts);
  } else {
    stats.push(run.found + ' selected', run.imported + ' created', run.failed + ' failed');
  }
  const pending = run.issues.filter(issue => issue.stage === 'approval').length;
  const spotify = run.issues.filter(issue => issue.stage === 'spotify').length;
  if (pending) stats.push(pending + ' awaiting Spotify approval');
  if (spotify) stats.push(spotify + (spotify === 1 ? ' Spotify error' : ' Spotify errors'));
  if (stats.length) item.append(historyElement('p', stats.join(' · '), 'history-stats'));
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
    // Keep the disclosure state even when a new result moves this run into history.
    details.id = 'issues-' + encodeURIComponent(run.id);
    details.open = document.getElementById(details.id)?.open ?? (run.issues.length <= 3);
    details.append(historyElement('summary', 'Article details (' + run.issues.length + ')'));
    const issues = historyElement('ul');
    for (const issue of run.issues) {
      const row = historyElement('li');
      const title = issue.title || 'Bookmark ' + issue.bookmarkId;
      const info = historyElement('div');
      info.append(historyElement('span', title), historyElement('div', importStages[issue.stage], 'form-help'));
      row.append(info);
      if (issue.stage === 'spotify' || issue.stage === 'approval') {
        const review = historyElement('button', 'View episode', 'btn btn-ghost btn-sm history-episode');
        review.type = 'button';
        review.dataset.navigation = 'true';
        review.setAttribute('aria-label', 'View episode – ' + title);
        review.addEventListener('click', () => reviewImportEpisode(issue.bookmarkId));
        row.append(review);
      }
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
  const status = paused ? 'Paused · Retry manually' : 'Waiting for an import from ' + formatLogTimestamp(article.nextRetryAt);
  const attempts = article.attempts + (article.attempts === 1 ? ' attempt' : ' attempts');
  const stats = historyElement('p', '', 'history-stats');
  stats.append(historyElement('span', importStages[article.stage] + ' · ' + attempts));
  info.append(historyElement('strong', title), stats,
    historyElement('p', status, paused ? 'failure-paused' : 'form-help'));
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

function renderImportHistory(runs) {
  const latest = document.getElementById('latestImport');
  const earlier = document.getElementById('importHistory');
  const active = document.activeElement;
  const previous = active?.closest('#latestImport .latest-run, #importHistory .history-row');
  // A run's issues are immutable. Only its final retry button can disappear.
  const index = previous ? [...previous.querySelectorAll('summary, button')].indexOf(active) : -1;
  const rows = runs.map((run, i) => {
    const row = renderRun(run, i === 0);
    row.dataset.runId = run.id;
    return row;
  });
  latest.replaceChildren(rows[0] || historyElement('p', 'Your next import will appear here.', 'card history-stats'));
  document.getElementById('historyPanel').hidden = rows.length < 2;
  earlier.replaceChildren(...rows.slice(1));
  updateRunControls();
  if (previous) {
    const match = rows.find(row => row.dataset.runId === previous.dataset.runId);
    const target = match?.querySelectorAll('summary, button')[index];
    (target && !target.disabled ? target : document.getElementById('tabBtnImports')).focus();
  }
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
    // Put manual interventions first, then show the earliest timed retries.
    const time = stamp => stamp ? Date.parse(stamp) : 0;
    providers.sort((a, b) => time(a.retryAt) - time(b.retryAt));
    failures.sort((a, b) => time(a.nextRetryAt) - time(b.nextRetryAt));
    renderProviders(providers);
    document.getElementById('failurePanel').hidden = failures.length === 0;
    document.getElementById('failureCount').textContent = '(' + failures.length + ')';
    document.getElementById('failureList').replaceChildren(...failures.map(renderFailure));
    document.getElementById('deletedPanel').hidden = deleted.length === 0;
    document.getElementById('deletedCount').textContent = '(' + deleted.length + ')';
    document.getElementById('deletedList').replaceChildren(...deleted.map(renderDeleted));
    renderImportHistory(runs);
    // A badge jump can precede the arrival of the new sections above System health.
    const heading = document.getElementById('healthHeading');
    if (document.activeElement === heading) heading.scrollIntoView({ block: 'nearest' });
  } catch (error) {
    if (version === historyVersion && error.message !== 'auth') notice.textContent = 'Could not load import history. Reopen this tab to retry.';
  }
}

const providerNames = { instapaper: 'Instapaper', translation: 'Translation', openai: 'OpenAI-compatible TTS', 'edge-tts': 'Edge TTS' };
// The imports API calls the narration service "openai". In health diagnostics
// that same key means translation. Never change the selected TTS provider here.
const providerSections = {
  instapaper: 'instapaperHeading', translation: 'translationHeading',
  openai: 'ttsHeading', 'edge-tts': 'ttsHeading',
};
const providerReturn = document.getElementById('providerReturn');
providerReturn.addEventListener('click', () => {
  const service = providerReturn.dataset.service;
  switchTab('imports');
  const source = document.getElementById('pause-' + service);
  if (source) {
    source.parentElement.querySelector('.provider-settings').focus({ preventScroll: true });
    source.scrollIntoView({ block: 'center' });
  }
});

let lastProviderSnapshot;
function renderProviders(providers) {
  // Leave identical rows in place so polling cannot interrupt keyboard users.
  const snapshot = JSON.stringify(providers);
  if (lastProviderSnapshot === snapshot) return;
  lastProviderSnapshot = snapshot;
  const active = document.activeElement;
  const service = active?.dataset?.pausedService;
  document.getElementById('providerPanel').hidden = !providers.length;
  document.getElementById('providerList').replaceChildren(...providers.map(renderProvider));
  if (!service) return;
  const source = document.getElementById('pause-' + service);
  if (!source) {
    document.getElementById('tabBtnImports').focus();
    return;
  }
  updateRunControls();
  const check = source.parentElement.querySelector('[data-retry-at]');
  const target = active.dataset.navigation || check.disabled ? source.parentElement.querySelector('.provider-settings') : check;
  target.focus();
}

function renderProvider(pause) {
  const reasons = { credentials: 'Check credentials and permissions', quota: 'Quota exhausted', 'rate-limit': 'Rate limited', outage: 'Temporarily unavailable' };
  const row = historyElement('li', '', 'history-row');
  const info = historyElement('div');
  const name = providerNames[pause.service];
  const timing = pause.retryAt ? 'Checks available from ' + formatLogTimestamp(pause.retryAt)
    : pause.reason === 'quota' ? 'Review usage and billing with your provider, then check the service.'
    : 'Save any changes, then check the service to resume imports.';
  info.id = 'pause-' + pause.service;
  info.append(historyElement('strong', name + ' · ' + reasons[pause.reason]),
    historyElement('p', (pause.deferred ? pause.deferred + ' deferred · ' : '') + timing, 'history-stats'));
  const button = historyElement('button', 'Check service', 'btn btn-ghost btn-sm');
  button.dataset.pausedService = pause.service;
  button.setAttribute('aria-describedby', info.id);
  button.dataset.retryAt = String(Date.parse(pause.retryAt) || 0);
  button.addEventListener('click', async () => {
    if (!confirm('Test ' + name + ' with saved settings? This may incur a small charge. Success resumes eligible articles on the next import.')) return;
    button.dataset.checking = 'true';
    updateRunControls();
    try {
      const r = await apiFetch('/api/providers/' + encodeURIComponent(pause.service) + '/check', { method: 'POST' });
      const data = await r.json();
      showToast(r.ok ? 'Service ready for the next import.' : data.error, r.ok ? 'success' : 'error');
    } catch {
      showToast('Could not check service.', 'error');
    } finally {
      await loadImports();
      delete button.dataset.checking;
      updateRunControls();
    }
  });
  const settings = historyElement('button', 'Open settings', 'btn btn-sm provider-settings');
  settings.type = 'button';
  settings.dataset.navigation = 'true';
  settings.dataset.pausedService = pause.service;
  settings.setAttribute('aria-label', 'Open settings for ' + name);
  settings.addEventListener('click', () => {
    providerReturn.dataset.service = pause.service;
    providerReturn.hidden = false;
    jumpToConfig(providerSections[pause.service]);
  });
  const actions = historyElement('div', '', 'provider-actions');
  actions.append(button, settings);
  row.append(info, actions);
  return row;
}
