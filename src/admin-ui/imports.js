// The server supplies a snapshot of the last 25 runs. Article titles are untrusted text.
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
    if (!prompt || confirm(prompt)) triggerPipeline(path);
  });
  return button;
}

function renderRun(run) {
  const item = historyElement('li', '', 'history-row');
  const summary = historyElement('div', '', 'history-heading');
  const label = { completed: 'Completed', partial: 'Partial', failed: 'Failed' }[run.status];
  summary.append(historyElement('strong', importKinds[run.kind] + ' · ' + formatLogTimestamp(run.finishedAt)),
    historyElement('span', label, 'badge history-' + run.status));
  const stats = [run.found + ' selected', run.imported + ' created', run.failed + ' failed'];
  const pending = run.issues.filter(issue => issue.stage === 'approval').length;
  const spotify = run.issues.filter(issue => issue.stage === 'spotify').length;
  if (pending) stats.push(pending + ' awaiting approval');
  if (spotify) stats.push(spotify + (spotify === 1 ? ' Spotify error' : ' Spotify errors'));
  item.append(summary, historyElement('p', run.problem || stats.join(' · '), 'history-stats'));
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
    item.append(importAction('Retry failed articles (' + run.retryable + ')',
      '/api/imports/' + encodeURIComponent(run.id) + '/retry'));
  }
  return item;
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
    const { runs, deleted } = await response.json();
    if (version !== historyVersion) return;
    notice.textContent = '';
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
