const { DEFAULT_OPENAI_TTS, TTS_VOICE_SUGGESTIONS, DEFAULT_TITLE_PROMPT, DEFAULT_TEXT_PROMPT } = ADMIN_DEFAULTS;

// ── State ──
let currentConfig = null;
let onboardingStatus = null;
let importStatus = null;
let startingImport = false;
let statusRequestVersion = 0;
let lastImportId;
let initialTabApplied = false;
let logEntries = [];
let latestLogId = 0;
let logRequestVersion = 0;

// ── Tab switching ──
// Manual activation avoids fetching imports and logs while arrowing past a tab.
function navigateTabs(event) {
  const tabs = [...event.currentTarget.querySelectorAll('[role="tab"]:not([hidden])')];
  const index = tabs.indexOf(event.target);
  if (index < 0 || event.altKey || event.ctrlKey || event.metaKey) return;
  let next;
  switch (event.key) {
    case 'Home': next = 0; break;
    case 'End': next = tabs.length - 1; break;
    case 'ArrowRight': next = (index + 1) % tabs.length; break;
    case 'ArrowLeft': next = (index + tabs.length - 1) % tabs.length; break;
    default: return;
  }
  event.preventDefault();
  tabs[next].focus();
}

function initTabs() {
  const list = document.getElementById('adminTabs');
  for (const tab of list.querySelectorAll('[role="tab"]')) {
    const panel = document.getElementById(tab.getAttribute('aria-controls'));
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', tab.id);
    panel.tabIndex = 0;
  }
  list.addEventListener('keydown', navigateTabs);
}

function switchTab(name, focus = true) {
  const tabs = [...document.querySelectorAll('.tab')];
  const selected = tabs.find(tab => !tab.hidden && tab.getAttribute('aria-controls') === 'tab-' + name);
  if (!selected) return;
  if (name !== 'episodes' && typeof cancelEpisodeDeletes === 'function') cancelEpisodeDeletes();
  for (const tab of tabs) {
    const active = tab === selected;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    document.getElementById(tab.getAttribute('aria-controls')).classList.toggle('active', active);
  }
  document.getElementById('skipToContent').href = '#' + selected.getAttribute('aria-controls');
  if (focus) selected.focus();
  if (name !== 'imports' && typeof closeAudioReview === 'function') closeAudioReview();
  if (name === 'logs') {
    loadLogs(true);
  }
  if (name === 'imports') {
    loadImports();
    if (typeof loadHealth === 'function') loadHealth();
  }
  if (name !== 'config') document.getElementById('providerReturn').hidden = true;
}

// ── Toast notifications ──
let toastTimer;
function showToast(msg, type = 'success', durationMs = 3000) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'toast ' + type + ' show';
  if (toastTimer !== undefined) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), durationMs);
}

// ── Format helpers ──
function formatDuration(seconds) {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m + ':' + String(s).padStart(2, '0');
}

function formatDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  const now = new Date();
  const diff = now - d;
  if (diff < 60000) return 'just now';
  if (diff < 3600000) return Math.floor(diff / 60000) + 'm ago';
  if (diff < 86400000) return Math.floor(diff / 3600000) + 'h ago';
  return d.toLocaleDateString('sv-SE') + ' ' + d.toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit' });
}

function formatLogTimestamp(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('sv-SE') + ' ' + d.toLocaleTimeString('sv-SE', { hour12: false });
}

function episodeDate(iso) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return '';
  const year = d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric';
  const date = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year });
  return `<time datetime="${d.toISOString()}" title="${formatLogTimestamp(d)}">${date}</time>`;
}

const episodeIcons = {
  play: 'M6 4.8 Q6 3.2 7.5 4 L20 11 Q21.5 12 20 13 L7.5 20 Q6 20.8 6 19.2Z',
  pause: 'M6 5h4v14H6z M14 5h4v14h-4z',
  edit: 'M12 20h9 M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z',
  voice: 'M3 10v4 M7.5 6v12 M12 2v20 M16.5 7v10 M21 10v4',
  trash: 'M3 6h18 M9 6V3h6v3 M5 6l1 14q0 1 1 1h10q1 0 1-1l1-14 M10 10v7 M14 10v7',
  check: 'M5 12l4 4 10-10',
  chevron: 'M6 9l6 6 6-6',
  alert: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M12 7v6 M12 17h.01',
  removed: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M8 12h8',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M12 6v6l4 2',
  upload: 'M12 16V3 M6 9l6-6 6 6 M4 15v5h16v-5',
  retry: 'M3 4v6h6 M3 10a9 9 0 1 1 1 7',
};

function episodeIcon(name) {
  return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${episodeIcons[name]}"/></svg>`;
}

function spotifyEpisodeStatus(spotify, job) {
  if (job?.status === 'queued') return { filter: 'active', label: 'Queued', title: 'Spotify retry queued', icon: 'clock' };
  if (job?.status === 'running') return job.mode === 'status'
    ? { filter: 'active', label: 'Checking', title: 'Checking Spotify status', icon: 'retry' }
    : { filter: 'active', label: 'Uploading', title: 'Uploading to Spotify', icon: 'upload' };
  if (!spotify) return null;
  if (spotify.removedAt) return { filter: 'removed', label: 'Removed', title: 'Removed from Spotify', icon: 'removed' };
  if (spotify.error && spotify.errorHandledAt && !spotify.awaitingApproval) return {
    filter: 'handled', label: 'Handled', title: 'Reviewed Spotify error', icon: 'clock',
    action: spotify.episodeUri || spotify.episodeId ? 'Retry status check' : 'Retry upload',
  };
  if (spotify.awaitingApproval) return {
    filter: 'review', label: 'Review', title: 'Spotify full · Awaiting approval', icon: 'clock', action: 'Review upload',
  };
  if (spotify.error) return spotify.episodeUri || spotify.episodeId
    ? { filter: 'unverified', label: 'Unverified', title: 'Spotify status check failed', icon: 'alert', action: 'Retry status check' }
    : { filter: 'failed', label: 'Failed', title: 'Spotify upload failed', icon: 'alert', action: 'Retry upload' };
  if (spotify.uploadedAt || spotify.episodeUri || spotify.episodeId) {
    return { filter: 'uploaded', label: 'Uploaded', title: 'Spotify uploaded', icon: 'check' };
  }
  return null;
}

// ── API calls ──
async function apiFetch(url, opts = {}) {
  const r = await fetch(url, { credentials: 'include', ...opts });
  if (r.status === 401) { window.location.href = '/admin'; throw new Error('auth'); }
  return r;
}

function setupFieldChanged(field) {
  const [, group, key] = field.id.split('-');
  return field.value !== (currentConfig[group]?.[key] ?? '');
}

function setupHasChanges() {
  return Boolean(currentConfig && Array.from(setupPanel.querySelectorAll('input')).some(setupFieldChanged));
}

function setupImportScope() {
  const tags = currentConfig.filters?.tags || [];
  const limit = currentConfig.schedule?.max_articles_per_run ?? 10;
  let source = 'All eligible articles';
  if (tags.length) {
    source = tags.length > 3 || tags.join('').length > 48
      ? 'Filtered by ' + tags.length + (tags.length === 1 ? ' tag' : ' tags')
      : (tags.length === 1 ? 'Tag ' : 'Tags ') + tags.map(tag => '“' + tag + '”').join(' or ');
  }
  return source + ' · Up to ' + limit + ' per run';
}

function updateSetupGuide(advance = false) {
  if (!currentConfig || !onboardingStatus) return;
  const steps = onboardingStatus.steps || [];
  document.getElementById('setupScope').textContent = setupImportScope();
  const next = document.getElementById('setupNext');
  let missing;
  for (const section of setupPanel.querySelectorAll('.setup-section')) {
    const saved = steps.some(step => step.id === section.dataset.step && step.status === 'complete');
    const inputs = Array.from(section.querySelectorAll('input'));
    const changed = inputs.some(setupFieldChanged);
    const state = changed ? 'Unsaved' : saved ? 'Saved' : 'Incomplete';
    const badge = section.querySelector('summary span');
    // Set defaults once. Polls must leave manual and validation disclosures alone.
    if (!badge.textContent && !changed) section.open = !saved && !missing;
    badge.textContent = state;
    missing ??= inputs.find(field => !field.value.trim());
  }

  const dirty = setupHasChanges();
  const save = document.getElementById('setupSaveBtn');
  if (!save.dataset.saving) save.textContent = missing ? 'Save progress' : 'Save setup';
  next.hidden = dirty || onboardingStatus.runnable;
  if (next.hidden) {
    if (advance && !dirty) document.getElementById('setupRunBtn').focus();
    return;
  }
  if (missing) {
    const labels = {
      'setup-instapaper-username': 'Instapaper username',
      'setup-instapaper-password': 'Instapaper password',
      'setup-translation-api_key': 'translation API key',
      'setup-server-base_url': 'base URL',
    };
    next.textContent = 'Add ' + (labels[missing.id] || missing.labels[0].textContent);
    const focusMissing = () => {
      missing.closest('details').open = true;
      missing.focus();
    };
    next.onclick = focusMissing;
    if (advance) focusMissing();
    return;
  }
  if (steps.some(step => step.id === 'tts' && step.status !== 'complete')) {
    next.textContent = 'Configure narration';
    next.onclick = () => {
      switchTab('config');
      document.getElementById('cfg-tts-provider').focus();
    };
  } else {
    next.textContent = 'Review setup issues';
    next.onclick = () => {
      const details = document.getElementById('setupDetails');
      details.open = true;
      details.querySelector('summary').focus();
    };
  }
  if (advance) next.focus();
}

function renderOnboardingStatus(status) {
  onboardingStatus = status;
  syncFeedActions();

  const setupComplete = Boolean(status.recovery || (status.runnable && status.firstRunComplete && !setupHasChanges()));
  const setupTabBtn = document.getElementById('tabBtnSetup');
  if (setupTabBtn) setupTabBtn.hidden = setupComplete;

  document.getElementById('setupHeading').textContent = status.runnable ? 'Create your first episode' : 'Set up your podcast';
  const required = (status.steps || []).filter(step => step.required);
  const completed = required.filter(step => step.status === 'complete').length;
  const progress = document.getElementById('setupProgress');
  progress.max = required.length;
  progress.value = completed;
  const summary = document.getElementById('setupSummary');
  const message = completed + ' of ' + required.length + ' requirements met';
  if (summary.textContent !== message) summary.textContent = message;
  document.getElementById('setupSteps').innerHTML = required.map(step =>
    '<li>' + escapeHtml(step.label) + ' · ' + (step.status === 'complete' ? 'Complete' : 'Incomplete') + '</li>'
  ).join('');
  document.getElementById('setupBlockers').innerHTML = (status.blockingIssues || []).map(issue =>
    '<li>' + escapeHtml(issue) + '</li>'
  ).join('');
  updateSetupGuide();
  updateRunControls();

  if (!initialTabApplied) {
    switchTab(setupComplete ? 'episodes' : 'setup', false);
    initialTabApplied = true;
  } else if (setupComplete && document.getElementById('tab-setup')?.classList.contains('active')) {
    switchTab('episodes');
  }
}

function updateRunControls() {
  const busy = importStatus === 'queued' || importStatus === 'running';
  const canRun = Boolean(onboardingStatus?.runnable && importStatus && !busy && !startingImport);
  const statusText = {
    idle: '',
    queued: 'Import queued.',
    running: 'Import running…',
    completed: 'Import completed.',
    partial: 'Partial import.',
    failed: 'Import failed.',
  }[importStatus] ?? (statusRefresh.failed ? 'Import status unavailable.' : 'Checking import status…');
  const status = document.getElementById('importStatus');
  if (status.textContent !== statusText) status.textContent = statusText;
  document.getElementById('reviewImport').hidden = importStatus !== 'partial' && importStatus !== 'failed';
  const setupHint = document.getElementById('setupRunHint');
  const dirty = setupHasChanges();
  const ready = onboardingStatus?.runnable && !dirty;
  const save = document.getElementById('setupSaveBtn');
  save.hidden = !dirty;
  save.disabled = !dirty || save.dataset.saving === 'true';
  document.getElementById('setupRunBtn').hidden = !ready;
  const setupHintText = !ready ? 'Setup enables scheduled imports. Fees may apply.'
    : importStatus === 'completed' && !onboardingStatus.firstRunComplete
      ? 'No episode yet. Check Imports for waiting articles.'
      : statusText || 'Ready for your first import.';
  if (setupHint.textContent !== setupHintText) setupHint.textContent = setupHintText;
  const label = startingImport ? 'Requesting import…'
    : importStatus === 'queued' ? 'Queued…'
    : importStatus === 'running' ? 'Running…'
    : configHasChanges() ? 'Review & run' : 'Run Now';
  document.querySelectorAll('#tab-imports button').forEach(button => {
    if (!button.dataset.navigation && !button.dataset.audioReview) {
      const checking = button.dataset.checking === 'true';
      const wait = Number(button.dataset.retryAt || 0) - Date.now();
      button.disabled = !canRun || checking || wait > 0;
      if (button.dataset.retryAt) {
        const text = checking ? 'Checking…' : wait > 0 ? 'Check in ' + Math.ceil(wait / 60000) + ' min' : 'Check service';
        if (button.textContent !== text) button.textContent = text;
      }
    }
  });
  for (const id of ['triggerBtn', 'setupRunBtn']) {
    const btn = document.getElementById(id);
    if (btn.textContent.trim() !== label) btn.textContent = label;
    btn.disabled = !canRun || dirty || configFeedback.dataset.state === 'busy';
    btn.title = dirty ? 'Save your changes in Setup before importing'
      : onboardingStatus?.recovery ? 'Review Library recovery before importing'
      : onboardingStatus && !onboardingStatus.runnable ? 'Complete setup before running the pipeline' : '';
  }
}

async function loadOnboardingStatus() {
  try {
    const r = await apiFetch('/api/onboarding/status');
    const status = await r.json();
    renderOnboardingStatus(status);
  } catch (e) {
    if (e.message !== 'auth') console.error('Failed to load onboarding status:', e);
  }
}

// A successful poll can return the same data. Track freshness independently of rendering.
const statusRefresh = { name: 'Import status', updated: null, failed: false };
const libraryRefresh = { name: 'Episodes', updated: null, failed: false };

function recordRefresh(source, failed) {
  if (!failed) source.updated = new Date();
  if (source.failed === failed) return;
  source.failed = failed;
  const warning = document.getElementById('refreshWarning');
  const message = document.getElementById('refreshMessage');
  const errors = [statusRefresh, libraryRefresh].filter(item => item.failed);
  if (!errors.length && warning.contains(document.activeElement)) {
    document.querySelector('[role="tab"][aria-selected="true"]').focus({ preventScroll: true });
  }
  warning.hidden = !errors.length;
  const describe = (name, updated) => updated
    ? name + ' may be out of date. Last updated ' + updated.toLocaleTimeString() + '.'
    : name + ' could not be loaded.';
  if (errors.length === 2 && Boolean(statusRefresh.updated) === Boolean(libraryRefresh.updated)) {
    const earlier = statusRefresh.updated < libraryRefresh.updated ? statusRefresh : libraryRefresh;
    message.textContent = describe('Episodes and import status', earlier.updated);
  } else {
    message.textContent = errors.map(item => describe(item.name, item.updated)).join(' ');
  }
}

async function retryRefresh(button) {
  if (button.getAttribute('aria-disabled') === 'true') return;
  button.setAttribute('aria-disabled', 'true');
  button.textContent = 'Retrying…';
  try {
    await Promise.all([statusRefresh.failed && loadStatus(), libraryRefresh.failed && loadEpisodes()]);
  } finally {
    button.removeAttribute('aria-disabled');
    button.textContent = 'Retry';
  }
}

async function loadStatus() {
  if (startingImport) return;
  const requestVersion = ++statusRequestVersion;
  try {
    const r = await apiFetch('/api/status');
    if (!r.ok) throw new Error('Could not load import status');
    const data = await r.json();
    if (requestVersion !== statusRequestVersion) return;
    recordRefresh(statusRefresh, false);
    document.getElementById('episodeCount').textContent = data.episodeCount;
    document.getElementById('lastRun').textContent = formatDate(data.lastRun);
    const finished = lastImportId !== data.lastImportId ||
      (importStatus !== data.importStatus && ['completed', 'partial', 'failed'].includes(data.importStatus));
    lastImportId = data.lastImportId;
    if (Boolean(data.recovery) !== Boolean(onboardingStatus?.recovery) && onboardingStatus) {
      loadOnboardingStatus();
      if (typeof loadRecovery === 'function') loadRecovery();
    }
    importStatus = data.importStatus;
    updateRunControls();
    if (finished) {
      if (typeof loadHealth === 'function') loadHealth();
      loadEpisodes();
      loadOnboardingStatus();
      if (document.getElementById('tab-imports').classList.contains('active')) loadImports();
    }
  } catch (e) {
    if (e.message === 'auth' || requestVersion !== statusRequestVersion) return;
    recordRefresh(statusRefresh, true);
    updateRunControls();
  }
}

let lastEpisodePayload = '';
let episodesById = new Map();
let hasSpotifyEpisodes = false;
let episodeRequestVersion = 0;
let playingEpisodeId = null;
const episodeList = document.getElementById('episodeList');
const episodePlayer = document.getElementById('episodePlayer');
const episodeAudio = document.getElementById('episodeAudio');
const episodeAudioError = document.getElementById('episodeAudioError');
const episodeSeek = document.getElementById('episodeSeek');
const filteredPlayback = document.getElementById('filteredPlayback');
const episodeSearch = document.getElementById('episodeSearch');
const episodeSpotifyFilter = document.getElementById('episodeSpotifyFilter');
const episodeSort = document.getElementById('episodeSort');
const pendingDeletes = new Map();
const pendingEpisodeActions = new Set();

function matchesEpisode(ep, query, filter) {
  if (query && ![ep.title, ep.source].some(text => text?.toLowerCase().includes(query))) return false;
  if (!filter) return true;
  if (filter === 'errors') return Boolean(ep.spotifyReviewId);
  return filter === (spotifyEpisodeStatus(ep.spotify, ep.spotifyRetry)?.filter ?? 'none');
}

function sortedEpisodes(episodes, order) {
  const duration = order === 'shortest' || order === 'longest';
  const direction = order === 'oldest' || order === 'shortest' ? 1 : -1;
  return [...episodes].sort((a, b) => direction * (duration
    ? a.duration - b.duration
    : Date.parse(a.pubDate) - Date.parse(b.pubDate)));
}

function showEpisodeOptions(open = document.getElementById('episodeOptions').hidden) {
  document.getElementById('episodeOptions').hidden = !open;
  document.getElementById('episodeOptionsBtn').setAttribute('aria-expanded', String(open));
}

function resetEpisodeOptions() {
  episodeSpotifyFilter.value = '';
  episodeSort.value = 'newest';
  renderEpisodeList();
  document.getElementById('episodeOptionsBtn').focus();
}

function syncSpotifyFilter() {
  // Keep active filters reachable if the last matching upload disappears during polling.
  const spotify = currentConfig?.spotify_upload?.enabled || episodeSpotifyFilter.value || hasSpotifyEpisodes;
  document.getElementById('episodeSpotifyControl').hidden = !spotify;
  document.getElementById('episodeOptionsBtn').textContent = spotify ? 'Sort & filter' : 'Sort';
  const criteria = [];
  if (episodeSpotifyFilter.value) criteria.push('Spotify · ' + episodeSpotifyFilter.selectedOptions[0].textContent);
  if (episodeSort.value && episodeSort.value !== 'newest') criteria.push(episodeSort.selectedOptions[0].textContent);
  document.getElementById('episodeSelection').hidden = !criteria.length;
  document.getElementById('episodeCriteria').textContent = criteria.join(' · ');
}

function applyEpisodeFilters() {
  syncSpotifyFilter();
  const query = episodeSearch.value.trim().toLowerCase();
  const filter = episodeSpotifyFilter.value;
  let matches = 0;
  for (const ep of episodesById.values()) {
    const row = document.getElementById('episode-' + encodeURIComponent(ep.bookmarkId));
    if (!row) continue; // An Undo row stays available even if the filters change.
    row.hidden = !matchesEpisode(ep, query, filter);
    if (!row.hidden) matches++;
  }
  document.getElementById('episodeMatches').textContent = query || filter ? matches + ' of ' + episodesById.size : '';
  document.getElementById('episodeNoMatches').hidden = !episodesById.size || matches > 0 || pendingDeletes.size > 0 || (!query && !filter);
  syncEpisodePlayer();
}

function clearEpisodeFilters() {
  episodeSearch.value = '';
  episodeSpotifyFilter.value = '';
  applyEpisodeFilters();
  episodeSearch.focus();
}

episodeSearch.addEventListener('input', applyEpisodeFilters);
episodeSpotifyFilter.addEventListener('change', applyEpisodeFilters);
episodeSort.addEventListener('change', renderEpisodeList);

function episodeSource(ep) {
  let source = escapeHtml(ep.source || '');
  if (ep.originalUrl) {
    try {
      const url = new URL(ep.originalUrl);
      if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) {
        source = `<a href="${escapeHtml(url.href)}" target="_blank" rel="noopener noreferrer"
          title="Open original article">${source || 'Original article'}<span aria-hidden="true"> ↗</span></a>`;
      }
    } catch { /* Keep the plain source for malformed links. */ }
  }
  return source ? `<span class="episode-source">${source}</span>` : '';
}

function episodeJobActive(ep) {
  return Boolean(ep.spotifyRetry) || ['queued', 'running'].includes(ep.regeneration?.status);
}

function episodeBusy(ep) {
  const id = encodeURIComponent(ep.bookmarkId);
  return pendingDeletes.has(id) || pendingEpisodeActions.has(id) || episodeJobActive(ep);
}

// Polls replace entire rows. Remember a control by episode and action, never by
// its position among the buttons (Spotify actions can appear or disappear).
function captureEpisodeFocus() {
  const active = document.activeElement;
  const row = active?.closest('#episodeList .episode-item');
  if (!row) return null;
  const index = [...episodeList.querySelectorAll('.episode-item:not([hidden])')].indexOf(row);
  const panelId = active.closest('.episode-panel')?.id;
  const selector = active.tagName + (active.classList.length ? '.' + active.classList[0] : '');
  return { rowId: row.id, panelId, selector, index };
}

function focusNearbyEpisode(index) {
  const rows = episodeList.querySelectorAll('.episode-item:not([hidden])');
  const row = rows[Math.min(index, rows.length - 1)];
  (row?.querySelector('.episode-play, button:enabled') || episodeSearch).focus();
}

function restoreEpisodeFocus(focus) {
  const row = document.getElementById(focus.rowId);
  if (!row || row.hidden) return focusNearbyEpisode(focus.index);
  const scope = focus.panelId ? document.getElementById(focus.panelId) : row;
  const target = scope?.querySelector(focus.selector);
  if (target && !target.disabled && !target.closest('[hidden]')) {
    target.focus({ preventScroll: true });
  } else {
    (row.querySelector('.episode-more') || episodeSearch).focus();
  }
}

// Keep actions locked between submission and the next server snapshot, including during a poll.
function setEpisodePending(id, pending) {
  if (pending) pendingEpisodeActions.add(id);
  else pendingEpisodeActions.delete(id);
  const ep = episodesById.get(decodeURIComponent(id));
  const row = document.getElementById('episode-' + id);
  if (!row || !ep) return;
  const busy = episodeBusy(ep);
  // Return focus to the visible trigger before disabling the submitting control.
  if (pending && document.activeElement?.closest('.episode-item') === row) {
    const spotify = document.activeElement.matches('.episode-retry, .episode-handle');
    row.querySelector(spotify ? '.episode-review' : '.episode-more').focus();
  }
  for (const button of row.querySelectorAll('.episode-voice, .episode-edit-btn, .episode-delete, .episode-save, .episode-handle')) {
    button.disabled = busy;
  }
  const retry = row.querySelector('.episode-retry');
  if (retry) retry.disabled = busy || Boolean(ep.spotifyRetryIssue);
}

function regenerationStatus(job) {
  if (!job) return '';
  const voice = escapeHtml(job.voice);
  if (job.status === 'failed') {
    return `<div role="status" class="field-error">Could not regenerate with ${voice}. ${escapeHtml(job.error || '')}</div>`;
  }
  if (job.status === 'completed') return `<div role="status" class="episode-progress">Audio updated · ${voice}</div>`;
  return `<div role="status" class="episode-progress">${job.status === 'queued' ? 'Regeneration queued' : 'Regenerating audio…'} · ${voice}</div>`;
}

function renderSpotifyStatus(ep, id, status) {
  if (!status) return '';
  const content = episodeIcon(status.icon) + '<span>Spotify · ' + status.label + '</span>';
  if (status.action) {
    return `<button class="episode-status episode-review${status.filter === 'handled' ? ' episode-handled' : ''}" title="${status.title}" aria-label="Spotify · ${status.label}"
      aria-describedby="title-${id}" aria-expanded="false" aria-controls="spotify-${id}"
      onclick="toggleEpisodePanel(this)">${content}${episodeIcon('chevron')}</button>`;
  }
  const tone = ep.spotifyRetry ? 'episode-progress' : status.icon === 'check' ? 'episode-uploaded' : '';
  return `<span class="episode-status ${tone}" role="status" title="${status.title}" aria-label="${status.title}">${content}</span>`;
}

function renderEpisode(ep) {
  const id = encodeURIComponent(ep.bookmarkId);
  if (pendingDeletes.has(id)) {
    const pending = pendingDeletes.get(id);
    return `<li class="episode-item episode-panel episode-undo" id="pending-${id}">
      <div><strong id="pending-title-${id}">${escapeHtml(ep.title)}</strong>
        <span role="timer" id="pending-time-${id}">${pending ? deleteCountdownText(pending.seconds) : 'Deleting…'}</span>
      </div>
      <button onclick="undoEpisodeDelete(this.dataset.episodeId)" data-episode-id="${id}"
        aria-describedby="pending-title-${id} pending-time-${id}" ${pending ? '' : 'disabled'}>Undo</button>
    </li>`;
  }
  const status = spotifyEpisodeStatus(ep.spotify, ep.spotifyRetry);
  const disabled = episodeBusy(ep) ? 'disabled' : '';
  return `<li class="episode-item" id="episode-${id}">
    <div class="episode-grid">
      <button class="episode-play" data-episode-id="${id}" aria-label="Play episode" title="Play episode"
        aria-describedby="title-${id}" onclick="playEpisode(this)"><span>${episodeIcon('play')}</span></button>
      <div class="episode-info">
        <div class="episode-title" id="title-${id}">${escapeHtml(ep.title)}</div>
        <div class="episode-meta">
          <span>${formatDuration(ep.duration)}</span>
          ${episodeSource(ep)}
          ${episodeDate(ep.pubDate)}
        </div>
        ${regenerationStatus(ep.regeneration)}
      </div>
      ${renderSpotifyStatus(ep, id, status)}
      <button class="episode-more" aria-label="More episode actions" aria-describedby="title-${id}"
        aria-expanded="false" aria-controls="actions-${id}" onclick="toggleEpisodePanel(this)">
        More${episodeIcon('chevron')}
      </button>
    </div>
    <div class="episode-panel episode-actions" id="actions-${id}" role="group" aria-label="Episode actions" aria-describedby="title-${id}" hidden>
      <button class="episode-edit-btn" aria-expanded="false" aria-controls="edit-${id}"
        onclick="toggleEpisodePanel(this)" ${disabled}>${episodeIcon('edit')}Edit title</button>
      <button class="episode-voice" aria-haspopup="dialog" data-episode-id="${id}"
        onclick="openRegeneration(this)" ${disabled}>${episodeIcon('voice')}Change narration voice</button>
      <button class="episode-delete" aria-haspopup="dialog" data-episode-id="${id}"
        onclick="confirmEpisodeDelete(this.dataset.episodeId)" ${disabled}>${episodeIcon('trash')}Delete episode</button>
    </div>
    ${status?.action ? `<div class="episode-panel" id="spotify-${id}" hidden>
      <div>
        <strong>${status.title}</strong>
        ${ep.spotify.episodeId || ep.spotify.episodeUri ? 'Spotify ID saved' : 'No Spotify ID saved'}
        ${ep.spotify.error ? '<pre>' + escapeHtml(ep.spotify.error) + '</pre>' : ''}
        ${ep.spotify.errorHandledAt ? '<div>Handled ' + escapeHtml(formatLogTimestamp(ep.spotify.errorHandledAt)) + ' · Excluded from monitoring</div>' : ''}
        ${ep.spotifyRetryIssue ? '<div class="spotify-retry-issue">' + escapeHtml(ep.spotifyRetryIssue) + '</div>' : ''}
      </div>
      ${ep.spotifyReviewId ? `<button class="episode-handle" data-episode-id="${id}" onclick="handleSpotifyError(this)" ${disabled}>Mark as handled</button>` : ''}
      <button class="episode-retry" data-episode-id="${id}" onclick="retrySpotifyEpisode(this)" ${ep.spotifyRetryIssue ? 'disabled' : disabled}>
        ${episodeIcon(ep.spotify.awaitingApproval ? 'upload' : 'retry')}${status.action}
      </button>
    </div>` : ''}
    <form class="episode-panel episode-edit-panel" id="edit-${id}" data-episode-id="${id}" hidden onsubmit="return saveEpisodeTitle(event, this)">
      <input type="text" class="episode-title-input" aria-label="Episode title" required>
      <button type="button" onclick="closeEpisodePanel()">Cancel</button>
      <button type="submit" class="episode-save" ${disabled}>Save</button>
    </form>
  </li>`;
}

function closeEpisodePanel(restoreFocus = true) {
  const current = episodeList.querySelector('[aria-expanded="true"]');
  if (!current) return;
  document.getElementById(current.getAttribute('aria-controls')).hidden = true;
  current.setAttribute('aria-expanded', 'false');
  if (restoreFocus) {
    const trigger = current.closest('.episode-actions') ? current.closest('li').querySelector('.episode-more') : current;
    trigger.focus();
  }
}

function toggleEpisodePanel(button) {
  const panel = document.getElementById(button.getAttribute('aria-controls'));
  const opening = panel.hidden;
  closeEpisodePanel(!opening);
  if (!opening) return;
  panel.hidden = false;
  button.setAttribute('aria-expanded', 'true');
  const titleInput = panel.querySelector('.episode-title-input');
  if (titleInput) {
    const ep = episodesById.get(decodeURIComponent(panel.dataset.episodeId || ''));
    if (ep) titleInput.value = ep.title;
    titleInput.removeAttribute('aria-invalid');
    titleInput.focus();
    titleInput.select();
    return;
  }
  panel.querySelector('button:enabled')?.focus();
}

async function saveEpisodeTitle(event, form) {
  event.preventDefault();
  const id = form.dataset.episodeId || '';
  const ep = episodesById.get(decodeURIComponent(id));
  if (!ep || episodeBusy(ep)) return false;
  const input = form.querySelector('.episode-title-input');
  const saveBtn = form.querySelector('.episode-save');
  const cancelBtn = form.querySelector('button[type="button"]');
  const title = input ? input.value.trim() : '';
  if (!title) {
    input?.setAttribute('aria-invalid', 'true');
    input?.focus();
    showToast('Title is required', 'error');
    return false;
  }
  input.removeAttribute('aria-invalid');
  setEpisodePending(id, true);
  input.disabled = true;
  if (cancelBtn) cancelBtn.disabled = true;
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';
  }
  try {
    const r = await apiFetch('/api/episodes/' + id, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'Failed to update title');
    if (document.getElementById('edit-' + id)?.hidden === false) closeEpisodePanel(false);
    lastEpisodePayload = '';
    await loadEpisodes();
    showToast('Episode updated');
  } catch (e) {
    if (e.message !== 'auth') showToast(e.message || 'Network error', 'error');
  } finally {
    input.disabled = false;
    if (cancelBtn) cancelBtn.disabled = false;
    if (saveBtn) {
      saveBtn.textContent = 'Save';
    }
    setEpisodePending(id, false);
  }
  return false;
}

episodeList.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeEpisodePanel();
});

const regenerateDialog = document.getElementById('regenerateDialog');
const regenerateVoice = document.getElementById('regenerateVoice');
const regenerateError = document.getElementById('regenerateError');
const regenerateSubmit = document.getElementById('regenerateSubmit');

function openRegeneration(button) {
  const id = button.dataset.episodeId;
  const ep = episodesById.get(decodeURIComponent(id));
  if (!ep || episodeBusy(ep)) return;
  closeEpisodePanel();
  const tts = currentConfig?.tts;
  const openai = tts?.provider === 'openai';
  const settings = { ...DEFAULT_OPENAI_TTS, ...tts?.openai };
  const suggestions = !tts ? [] : openai
    ? [settings.voice, ...(TTS_VOICE_SUGGESTIONS[openAiVoiceKey(settings.api_mode, settings.model)] || [])]
    : [tts.voice, 'sv-SE-SofieNeural', 'sv-SE-MattiasNeural'];
  setTtsSuggestions('episodeVoiceSuggestions', [...new Set(suggestions)].filter(voice => voice && voice !== ep.voice));
  document.getElementById('regenerateProvider').textContent = '· ' + (!tts ? 'Current TTS provider' : openai ? 'OpenAI / compatible' : 'Edge TTS');
  document.getElementById('regenerateTitle').textContent = ep.title;
  document.getElementById('regenerateCurrent').textContent = ep.voice ? 'Current voice · ' + ep.voice : 'Enter a voice name for the current TTS provider.';
  regenerateDialog.dataset.episodeId = id;
  regenerateVoice.value = '';
  regenerateError.textContent = '';
  regenerateDialog.showModal();
}

regenerateDialog.addEventListener('close', () => {
  restoreEpisodeOpener(regenerateDialog, regenerateDialog.dataset.episodeId);
});
regenerateDialog.addEventListener('cancel', event => {
  if (regenerateSubmit.disabled) event.preventDefault();
});
regenerateVoice.addEventListener('input', () => { regenerateError.textContent = ''; });

async function regenerateEpisode(event) {
  event.preventDefault();
  if (regenerateSubmit.disabled) return;
  const id = regenerateDialog.dataset.episodeId;
  const ep = episodesById.get(decodeURIComponent(id));
  if (!ep || episodeBusy(ep)) {
    regenerateError.textContent = 'This episode is unavailable or busy. Close this dialog and try again later.';
    return;
  }
  const voice = regenerateVoice.value.trim();
  if (!voice || voice === ep.voice) {
    regenerateError.textContent = 'Enter a different narration voice.';
    regenerateVoice.focus();
    return;
  }
  setEpisodePending(id, true);
  regenerateError.textContent = '';
  regenerateSubmit.textContent = 'Requesting…';
  for (const control of regenerateDialog.querySelectorAll('input, button')) control.disabled = true;
  try {
    const r = await apiFetch('/api/episodes/' + id + '/regenerate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voice }),
    });
    if (r.status !== 202) {
      const data = await r.json().catch(() => ({}));
      throw new Error(data.error || 'Could not start regeneration.');
    }
    regenerateDialog.close();
    const current = episodesById.get(ep.bookmarkId);
    if (current) current.regeneration = { status: 'queued', voice };
    lastEpisodePayload = '';
    renderEpisodeList();
    loadEpisodes();
  } catch (e) {
    if (e.message !== 'auth') regenerateError.textContent = e.message || 'Network error';
  } finally {
    setEpisodePending(id, false);
    for (const control of regenerateDialog.querySelectorAll('input, button')) control.disabled = false;
    regenerateSubmit.textContent = 'Regenerate audio';
  }
}

async function loadEpisodes() {
  const requestVersion = ++episodeRequestVersion;
  try {
    const r = await apiFetch('/api/episodes');
    if (!r.ok) throw new Error('Could not load episodes');
    const episodes = await r.json();
    if (requestVersion !== episodeRequestVersion) return;
    if (!Array.isArray(episodes)) throw new Error('Invalid episode list');
    recordRefresh(libraryRefresh, false);
    const payload = JSON.stringify(episodes);
    if (payload === lastEpisodePayload) return;
    if (lastEpisodePayload && currentConfig?.spotify_upload?.enabled &&
        !episodes.some(ep => ep.spotifyRetry) && episodes.some(spotifyCapacityChanged)) {
      loadSpotifyCapacity();
    }
    lastEpisodePayload = payload;
    const updated = new Map(episodes.map(ep => [ep.bookmarkId, ep]));
    // A replacement recording requires a new confirmation. Keep unrelated polls
    // and changes to the sort order from resetting the countdown.
    for (const [id, countdown] of pendingDeletes) {
      const key = decodeURIComponent(id);
      const current = updated.get(key);
      if (countdown && (!current || current.filename !== episodesById.get(key)?.filename || episodeJobActive(current))) {
        countdown.cancel();
        pendingDeletes.delete(id);
        showToast('Deletion canceled. Review the episode again.', 'warning');
      }
    }
    if (playingEpisodeId !== null) {
      const current = decodeURIComponent(playingEpisodeId);
      if (episodesById.get(current)?.filename !== updated.get(current)?.filename) stopEpisodePlayback();
    }
    episodesById = updated;
    hasSpotifyEpisodes = episodes.some(ep => ep.spotify || ep.spotifyRetry);
    renderEpisodeList();
  } catch (e) {
    if (e.message === 'auth' || requestVersion !== episodeRequestVersion) return;
    recordRefresh(libraryRefresh, true);
    if (!libraryRefresh.updated) episodeList.replaceChildren();
  }
}

// A local review alone should never trigger a Spotify request.
function spotifyCapacityChanged(ep) {
  const previous = episodesById.get(ep.bookmarkId);
  return previous?.spotifyRetry?.mode === 'upload' ||
    previous?.spotify?.episodeId !== ep.spotify?.episodeId || previous?.spotify?.episodeUri !== ep.spotify?.episodeUri ||
    previous?.spotify?.removedAt !== ep.spotify?.removedAt;
}

function emptyLibraryMessage() {
  const tags = currentConfig?.filters?.tags;
  if (!tags) return 'No episodes yet.';
  const hint = tags.length
    ? 'Tag an Instapaper article with ' + tags.map(tag => '“' + tag + '”').join(' or ') + '.'
    : 'Save an article in Instapaper. All eligible articles are checked, regardless of tag.';
  return 'No episodes yet. ' + hint + ' Then run an import.';
}

function renderEpisodeList() {
  if (!libraryRefresh.updated && !episodesById.size) return;
  const episodes = sortedEpisodes(episodesById.values(), episodeSort.value);
  const focus = captureEpisodeFocus();
  const expandedId = episodeList.querySelector('[aria-expanded="true"]')?.getAttribute('aria-controls');
  const activeEditInput = expandedId?.startsWith('edit-')
    ? document.getElementById(expandedId)?.querySelector('.episode-title-input')
    : null;
  const editDraft = activeEditInput ? {
    value: activeEditInput.value,
    focused: document.activeElement === activeEditInput,
    start: activeEditInput.selectionStart,
    end: activeEditInput.selectionEnd,
    invalid: activeEditInput.getAttribute('aria-invalid'),
  } : null;
  episodeList.innerHTML = episodes.length
    ? episodes.map(renderEpisode).join('')
    : '<li class="empty-state">' + escapeHtml(emptyLibraryMessage()) + '</li>';
  if (expandedId) {
    const panel = document.getElementById(expandedId);
    const button = panel?.closest('li').querySelector('[aria-controls="' + expandedId + '"]');
    if (button && (!button.disabled || editDraft)) {
      panel.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      if (editDraft) {
        const restoredInput = panel.querySelector('.episode-title-input');
        if (restoredInput) {
          restoredInput.value = editDraft.value;
          if (editDraft.invalid) restoredInput.setAttribute('aria-invalid', editDraft.invalid);
          if (editDraft.focused) {
            restoredInput.focus({ preventScroll: true });
            if (editDraft.start !== null && editDraft.end !== null) {
              restoredInput.setSelectionRange(editDraft.start, editDraft.end);
            }
          }
        }
      }
    }
  }
  applyEpisodeFilters();
  if (focus) restoreEpisodeFocus(focus);
}

function atLatestLog(viewer) {
  return viewer.scrollHeight - viewer.clientHeight - viewer.scrollTop <= 2;
}

function updateLogFollow() {
  const viewer = document.getElementById('logViewer');
  if (viewer.clientHeight) document.getElementById('logLatest').hidden = atLatestLog(viewer);
}

function jumpToLatest() {
  const viewer = document.getElementById('logViewer');
  viewer.focus({ preventScroll: true });
  viewer.scrollTop = viewer.scrollHeight;
  updateLogFollow();
}

function renderLogs(reset = false) {
  const viewer = document.getElementById('logViewer');
  const level = document.getElementById('logLevel').value;
  const entries = level ? logEntries.filter(entry => entry.level === level) : logEntries;
  const follow = reset || atLatestLog(viewer);
  // Wrapped lines have variable heights. Anchor to an entry, even when older entries expire.
  const anchor = !follow && Array.from(viewer.children).find(row =>
    row.offsetTop + row.offsetHeight > viewer.scrollTop);
  const offset = anchor ? anchor.offsetTop - viewer.scrollTop : 0;
  let restored;
  const rows = entries.map(entry => {
    const row = document.createElement('span');
    row.dataset.id = String(entry.id);
    if (anchor && row.dataset.id === anchor.dataset.id) restored = row;
    const timestamp = formatLogTimestamp(entry.timestamp);
    const severity = String(entry.level || 'info').toUpperCase().padEnd(5, ' ');
    const source = entry.source ? '[' + entry.source + ']' : '';
    row.textContent = '[' + timestamp + '] ' + severity + ' ' + source + ' ' + (entry.message || '');
    return row;
  });
  if (rows.length) viewer.replaceChildren(...rows);
  else viewer.textContent = logEntries.length ? 'No entries at this level.' : 'No logs yet.';
  const count = (level ? entries.length + ' of ' : '') + logEntries.length;
  document.getElementById('logsMeta').textContent = count + (logEntries.length === 1 ? ' entry' : ' entries');
  viewer.scrollTop = follow ? viewer.scrollHeight : restored ? restored.offsetTop - offset : 0;
  updateLogFollow();
}

async function loadLogs(forceFull = false) {
  const version = ++logRequestVersion;
  try {
    const sinceParam = !forceFull && latestLogId > 0
      ? '&since=' + encodeURIComponent(String(latestLogId))
      : '';
    const r = await apiFetch('/api/logs?limit=400' + sinceParam);
    if (!r.ok) throw new Error('Could not load logs');
    const { logs } = await r.json();
    if (version !== logRequestVersion) return;
    if (!Array.isArray(logs)) throw new Error('Invalid log response');
    document.getElementById('logError').textContent = '';
    if (sinceParam && !logs.length) return;
    logEntries = sinceParam ? logEntries.concat(logs).slice(-800) : logs;
    latestLogId = logEntries.at(-1)?.id ?? 0;
    renderLogs();
  } catch (e) {
    if (version === logRequestVersion && e.message !== 'auth') {
      document.getElementById('logError').textContent = 'Could not load logs. Try Refresh.';
    }
  }
}

function escapeHtml(s) {
  const d = document.createElement('div');
  d.textContent = s;
  return d.innerHTML;
}

function setFieldError(field, message) {
  const id = field.id + '-error';
  let error = document.getElementById(id);
  const references = (field.getAttribute('aria-describedby') || '').split(' ').filter(ref => ref && ref !== id);
  if (message) {
    if (!error) {
      error = document.createElement('div');
      error.id = id;
      error.className = 'field-error';
      field.closest('.form-group').append(error);
    }
    error.textContent = message;
    references.push(id);
    field.setAttribute('aria-invalid', 'true');
  } else {
    error?.remove();
    field.removeAttribute('aria-invalid');
  }
  if (references.length) field.setAttribute('aria-describedby', references.join(' '));
  else field.removeAttribute('aria-describedby');
}

function clearFieldErrors(container) {
  container.querySelectorAll('[aria-invalid="true"]').forEach(field => setFieldError(field, ''));
}

function showFieldErrors(data, findFieldId) {
  const remaining = [...(data.formErrors || [])];
  const fields = Object.entries(data.fieldErrors || {}).flatMap(([path, message]) => {
    const field = document.getElementById(findFieldId(path));
    const advanced = field?.closest('details');
    if (advanced) advanced.open = true;
    if (!field || !field.getClientRects().length) {
      remaining.push(path + ': ' + message);
      return [];
    }
    setFieldError(field, message);
    return [field];
  });
  fields.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1);
  fields[0]?.focus();
  if (fields.length) remaining.unshift('Check the highlighted fields.');
  return remaining.join(' ');
}

function clearEditedFieldError(event) {
  if (event.target.hasAttribute('aria-invalid')) setFieldError(event.target, '');
}

const setupPanel = document.getElementById('tab-setup');
const configPanel = document.getElementById('tab-config');
const ttsSettings = document.getElementById('tts-settings');
const setupFieldId = path => 'setup-' + path.replaceAll('.', '-');
function cfgFieldId(path) {
  if (path === 'admin.allowed_cidrs') return 'cfg-admin-cidrs';
  return 'cfg-' + path.replace(/^spotify_upload\./, 'spotify.').replace(/^feed_access\./, 'feed.access.').replaceAll('.', '-');
}
setupPanel.addEventListener('input', clearEditedFieldError);
configPanel.addEventListener('input', clearEditedFieldError);

function syncPlayButton() {
  if (playingEpisodeId === null) return;
  const playing = !episodeAudio.paused && !episodeAudio.error;
  const rowButton = document.getElementById('episode-' + playingEpisodeId)?.querySelector('.episode-play');
  for (const button of [rowButton, episodePlayer.hidden ? null : filteredPlayback]) {
    if (!button || button.hidden) continue;
    button.dataset.playing = String(playing);
    const action = playing ? 'Pause episode' : 'Play episode';
    const title = button.querySelector('bdi')?.textContent;
    button.title = title ? action + ' · ' + title : action;
    button.setAttribute('aria-label', button.title);
    button.firstElementChild.innerHTML = episodeIcon(playing ? 'pause' : 'play');
  }
}

function syncPlaybackTime() {
  if (playingEpisodeId === null) return;
  const duration = episodeAudio.duration;
  episodeSeek.disabled = !Number.isFinite(duration);
  episodeSeek.max = episodeSeek.disabled ? 0 : Math.floor(duration);
  episodeSeek.value = Math.floor(episodeAudio.currentTime);
  const elapsed = formatDuration(Number(episodeSeek.value));
  episodeSeek.setAttribute('aria-valuetext', elapsed);
  episodePlayer.querySelector('#episodeElapsed').textContent = elapsed;
  episodePlayer.querySelector('#episodeDuration').textContent = episodeSeek.disabled ? '—' : formatDuration(Number(episodeSeek.max));
}

episodeSeek.addEventListener('input', () => { episodeAudio.currentTime = Number(episodeSeek.value); });
episodeAudio.addEventListener('timeupdate', syncPlaybackTime);
episodeAudio.addEventListener('durationchange', syncPlaybackTime);
episodeAudio.addEventListener('play', syncPlayButton);
episodeAudio.addEventListener('pause', syncPlayButton);
episodeAudio.addEventListener('error', () => {
  if (playingEpisodeId === null) return;
  syncPlayButton();
  episodeAudioError.textContent = 'Could not load episode audio. It may be missing or your session may have expired.';
});

// Keep controls outside the tab panels so a filter, tab change or poll cannot detach them.
function syncEpisodePlayer() {
  if (playingEpisodeId === null) return;
  const row = document.getElementById('episode-' + playingEpisodeId);
  if (!row) return stopEpisodePlayback();
  filteredPlayback.dataset.episodeId = playingEpisodeId;
  filteredPlayback.querySelector('bdi').textContent = row.querySelector('.episode-title').textContent;
  episodePlayer.hidden = false;
  syncPlayButton();
  syncPlaybackTime();
}

function stopEpisodePlayback() {
  if (document.activeElement?.closest('#episodePlayer')) {
    document.querySelector('.tab.active').focus({ preventScroll: !document.activeElement.matches(':focus-visible') });
  }
  episodeAudio.removeAttribute('src');
  episodeAudio.load();
  episodePlayer.hidden = true;
  syncPlayButton();
  playingEpisodeId = null;
}

function initEpisodePlayer() {
  // Reserve the actual height, including wrapped error messages and the mobile safe area.
  new ResizeObserver(() => {
    const height = episodePlayer.offsetHeight;
    document.documentElement.style.setProperty('--player-space', height ? height + 16 + 'px' : '0px');
    if (height) revealControl(document.activeElement);
  }).observe(episodePlayer);

  function revealControl(control) {
    if (episodePlayer.hidden || !control.matches(':focus-visible') || control.closest('dialog, #episodePlayer')) return;
    if (control.getBoundingClientRect().bottom > episodePlayer.getBoundingClientRect().top - 4) {
      control.scrollIntoView({ block: 'nearest' });
    }
  }
  document.addEventListener('focusin', event => revealControl(event.target));
}

function playEpisode(button) {
  const id = button.dataset.episodeId;
  episodeAudioError.textContent = '';
  if (playingEpisodeId !== id || episodeAudio.error) {
    episodeAudio.pause();
    syncPlayButton();
    playingEpisodeId = id;
    episodeAudio.src = '/api/episodes/' + id + '/audio';
    syncEpisodePlayer();
  } else if (!episodeAudio.paused) {
    episodeAudio.pause();
    return;
  }
  episodeAudio.play().catch(error => {
    if (playingEpisodeId === id && error.name === 'NotAllowedError') {
      episodeAudioError.textContent = 'Playback was blocked. Press play to try again.';
    }
  });
}

async function reviewSpotifyDeletion(episode) {
  const capacity = await loadSpotifyCapacity();
  if (!capacity?.enabled) throw new Error('Check the Spotify connection in Configuration before reviewing this upload.');
  if (capacity.showId !== episode.spotify.showId) throw new Error('The Spotify show changed. Select the original show to review this upload.');
  if (capacity.issue) throw new Error(capacity.issue);
  const oldest = capacity.oldest;
  if (oldest) {
    const dialog = document.getElementById('spotifyReview');
    document.getElementById('spotifyReviewText').textContent =
      'Delete “' + (oldest.title || 'Untitled') + '” (' + formatDate(oldest.createdAt) +
      ') from Spotify to make room for “' + episode.title + '”?';
    dialog.returnValue = '';
    dialog.showModal();
    await new Promise(resolve => dialog.addEventListener('close', resolve, { once: true }));
    if (dialog.returnValue !== 'delete') return;
  }
  return { showId: capacity.showId, episodeId: oldest?.id || '' };
}

async function handleSpotifyError(btn) {
  const id = btn.dataset.episodeId;
  const ep = episodesById.get(decodeURIComponent(id));
  if (!ep?.spotifyReviewId || episodeBusy(ep)) return;
  if (!confirm('Mark the Spotify error for “' + ep.title + '” as handled?\n\n' +
    'This keeps the saved error and excludes it from monitoring. Nothing will be uploaded. ' +
    'New failures and other warnings will still alert.')) return;
  setEpisodePending(id, true);
  try {
    const r = await apiFetch('/api/episodes/' + id + '/spotify/handle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reviewId: ep.spotifyReviewId }),
    });
    if (!r.ok) throw new Error((await r.json()).error || 'Could not save the review.');
    showToast('Spotify error marked as handled');
  } catch (e) {
    if (e.message !== 'auth') showToast(e.message || 'Network error', 'error', 7000);
  } finally {
    await Promise.all([loadEpisodes(), loadHealth()]);
    setEpisodePending(id, false);
  }
}

async function retrySpotifyEpisode(btn) {
  const id = btn.dataset.episodeId;
  const ep = episodesById.get(decodeURIComponent(id));
  if (!ep?.spotify || ep.spotifyRetryIssue || episodeBusy(ep)) return;
  const confirmDuplicateRisk = !ep.spotify.awaitingApproval && !ep.spotify.episodeId && !ep.spotify.episodeUri;
  if (confirmDuplicateRisk) {
    const deletion = currentConfig?.spotify_upload?.auto_delete_oldest
      ? ' If the show is full, this can also remove the oldest eligible Spotify episode.' : '';
    if (!confirm('The previous upload may have succeeded. Check the show first. Retrying could create a duplicate.' + deletion + ' Continue?')) return;
  }
  setEpisodePending(id, true);
  try {
    const approval = ep.spotify.awaitingApproval ? await reviewSpotifyDeletion(ep) : undefined;
    if (ep.spotify.awaitingApproval && !approval) return;
    const r = await apiFetch('/api/episodes/' + btn.dataset.episodeId + '/spotify/retry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmDuplicateRisk, approval }),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || 'Could not start Spotify retry');
    showToast(approval ? 'Spotify upload queued' : 'Spotify retry queued');
    await loadEpisodes();
  } catch (e) {
    if (e.message !== 'auth') showToast(e.message || 'Network error', 'error', 7000);
  } finally {
    setEpisodePending(id, false);
  }
}

// Local deletions share the same confirmation and grace period. Spotify replacement
// is a separate action that takes effect immediately on approval.
const audioDeleteDialog = document.getElementById('audioDeleteDialog');
const deleteDelaySeconds = 10;

async function confirmLocalDelete(name, type) {
  const episode = type === 'episode';
  document.getElementById('audioDeleteHeading').textContent = episode ? 'Delete from Instapod?' : 'Delete this MP3?';
  document.getElementById('audioDeleteName').textContent = name;
  document.getElementById('audioDeleteWarning').textContent = episode
    ? 'This removes the MP3 and RSS entry and prevents automatic reimport. Any copy on Spotify stays unchanged.'
    : 'This permanently removes the file. Library backups skip unreferenced MP3s.';
  document.getElementById('audioDeleteHint').textContent =
    'You have ' + deleteDelaySeconds + ' seconds to undo. Switching admin tabs cancels deletion.';
  document.getElementById('audioDeleteConfirm').textContent = episode ? 'Delete episode' : 'Delete MP3';
  audioDeleteDialog.returnValue = '';
  audioDeleteDialog.showModal();
  await new Promise(resolve => audioDeleteDialog.addEventListener('close', resolve, { once: true }));
  return audioDeleteDialog.returnValue === 'delete';
}

function deleteCountdownText(seconds) {
  return 'Deleting in ' + seconds + ' s';
}

function startDeleteCountdown(update, commit) {
  const countdown = { seconds: deleteDelaySeconds, cancel: () => clearInterval(timer) };
  const timer = setInterval(() => {
    if (--countdown.seconds > 0) return update(deleteCountdownText(countdown.seconds));
    countdown.cancel();
    commit();
  }, 1000);
  return countdown;
}

// Polling can replace the opener while the dialog is open. Leave any new focus alone.
function restoreEpisodeOpener(dialog, id) {
  if (document.activeElement !== document.body && !dialog.contains(document.activeElement)) return;
  if (!document.getElementById('tab-episodes').classList.contains('active')) return;
  const row = document.getElementById('episode-' + id);
  const more = row && !row.hidden && row.querySelector('.episode-more');
  (more || episodeSearch).focus();
}

async function confirmEpisodeDelete(id) {
  const key = decodeURIComponent(id);
  const episode = episodesById.get(key);
  if (!episode || episodeBusy(episode)) return;
  closeEpisodePanel();
  const confirmed = await confirmLocalDelete(episode.title, 'episode');
  const current = episodesById.get(key);
  if (!confirmed || !current || current.filename !== episode.filename || current.title !== episode.title || episodeBusy(current) ||
      !document.getElementById('tab-episodes').classList.contains('active')) {
    restoreEpisodeOpener(audioDeleteDialog, id);
    if (confirmed) showToast('Deletion canceled. Review the episode again.', 'warning');
    return;
  }
  pendingDeletes.set(id, startDeleteCountdown(text => {
    const timer = document.getElementById('pending-time-' + id);
    if (timer) timer.textContent = text;
  }, () => deleteEpisode(id)));
  document.getElementById('episode-' + id).outerHTML = renderEpisode(current);
  applyEpisodeFilters();
  document.getElementById('pending-' + id).querySelector('button').focus();
}

function cancelEpisodeDeletes() {
  let canceled = false;
  for (const [id, countdown] of pendingDeletes) {
    if (!countdown) continue; // Request already sent.
    undoEpisodeDelete(id);
    canceled = true;
  }
  if (canceled) showToast('Episode deletion canceled.', 'warning');
}

function undoEpisodeDelete(id) {
  const countdown = pendingDeletes.get(id);
  if (!countdown) return;
  countdown.cancel();
  restoreEpisode(id);
}

function restoreEpisode(id) {
  pendingDeletes.delete(id);
  const row = document.getElementById('pending-' + id);
  if (!row) return;
  const focus = captureEpisodeFocus();
  row.outerHTML = renderEpisode(episodesById.get(decodeURIComponent(id)));
  applyEpisodeFilters();
  if (focus?.rowId === row.id) restoreEpisodeFocus({ ...focus, rowId: 'episode-' + id, panelId: null, selector: '.episode-more' });
}

async function deleteEpisode(id) {
  const row = document.getElementById('pending-' + id);
  const episode = episodesById.get(decodeURIComponent(id));
  if (!row || !episode) {
    pendingDeletes.delete(id);
    applyEpisodeFilters();
    return;
  }
  if (episodeJobActive(episode)) {
    restoreEpisode(id);
    showToast('This episode is busy. Wait until it finishes before deleting.', 'error');
    return;
  }
  const focus = captureEpisodeFocus();
  if (focus?.rowId === row.id) {
    const rows = episodeList.querySelectorAll('.episode-item:not([hidden])');
    focusNearbyEpisode(rows[focus.index + 1] ? focus.index + 1 : focus.index - 1);
  }
  pendingDeletes.set(id, null);
  document.getElementById('pending-time-' + id).textContent = 'Deleting…';
  row.querySelector('button').disabled = true;
  try {
    const r = await apiFetch('/api/episodes/' + id, { method: 'DELETE' });
    if (!r.ok) throw new Error((await r.json()).error || 'Failed to delete');
    pendingDeletes.delete(id);
    episodesById.delete(decodeURIComponent(id));
    document.getElementById('pending-' + id)?.remove();
    applyEpisodeFilters();
    showToast('Episode deleted. Re-import from Imports.');
    if (document.getElementById('tab-imports').classList.contains('active')) loadImports();
    loadStatus();
    loadEpisodes();
  } catch (e) {
    restoreEpisode(id);
    if (e.message !== 'auth') showToast(e.message || 'Network error', 'error');
  }
}

const runReview = document.getElementById('runReview');

function reviewConfigDraft() {
  runReview.close();
  switchTab('config');
  for (const [field, value] of savedFields) {
    if (!field.id.startsWith('cfg-') || configFieldValue(field) === value) continue;
    const details = field.closest('details');
    if (details) details.open = true;
    if (field.getClientRects().length && !field.disabled) {
      field.focus();
      field.scrollIntoView({ block: 'center' });
      return;
    }
  }
  document.getElementById('saveBtn').focus();
}

function runSavedConfig() {
  runReview.close();
  return triggerPipeline('/api/trigger', true);
}

async function triggerPipeline(path = '/api/trigger', useSaved = false) {
  if (onboardingStatus && !onboardingStatus.runnable) {
    showToast('Complete setup before running the pipeline', 'error');
    switchTab('setup');
    updateRunControls();
    return;
  }
  if (startingImport || importStatus === 'queued' || importStatus === 'running') return;
  if (path === '/api/trigger') {
    if (setupHasChanges() || configFeedback.dataset.state === 'busy') return;
    if (configHasChanges() && !useSaved) {
      const tags = currentConfig.filters?.tags || [];
      document.getElementById('runTags').textContent = tags.length
        ? tags.map(tag => '“' + tag + '”').join(' or ') : 'All eligible articles';
      document.getElementById('runLimit').textContent = (currentConfig.schedule?.max_articles_per_run ?? 10) + ' per run';
      runReview.showModal();
      return;
    }
  }
  startingImport = true;
  statusRequestVersion++;
  updateRunControls();
  try {
    const r = await apiFetch(path, { method: 'POST' });
    const data = await r.json();
    if (r.ok || data.status === 'busy') {
      importStatus = data.importStatus;
      if (!r.ok) showToast(data.message, 'error');
    } else if (data.status === 'blocked') {
      renderOnboardingStatus(data.onboarding);
      switchTab('setup');
    } else {
      showToast(data.error || 'Failed to trigger', 'error');
    }
  } catch (e) {
    importStatus = null;
    if (e.message !== 'auth') showToast('Failed to request import', 'error');
  } finally {
    startingImport = false;
    updateRunControls();
    loadStatus();
  }
}

// ── Spotify onboarding ──
function updateSpotifyDestination() {
  const mode = getValue('cfg-spotify-destination');
  const help = document.getElementById('spotifyDestinationHelp');
  help.dataset.mode = mode;
  help.textContent = {
    latest: 'Spotify uses your most recent show or creates one if you have none.',
    existing: 'All uploads go to the show with this ID or Spotify URI.',
    new: 'Each upload creates a separate show, even with the same title. Choose “Specific show” to keep episodes together.',
  }[mode];
  for (const [choice, group, id] of [
    ['existing', 'spotifyShowId', 'cfg-spotify-show_id'],
    ['new', 'spotifyNewShow', 'cfg-spotify-new_show'],
  ]) {
    const field = document.getElementById(id);
    document.getElementById(group).hidden = mode !== choice;
    field.disabled = mode !== choice;
    field.required = mode === choice;
    if (field.disabled && field.getAttribute('aria-invalid')) setFieldError(field, '');
  }
}

function spotifyDestinationUpdate() {
  const mode = getValue('cfg-spotify-destination');
  const showId = mode === 'existing' ? getValue('cfg-spotify-show_id').trim() : '';
  // Older configurations can contain both fields. The ID wins. Leave the pair
  // untouched on unrelated saves, even if a different title was tried and hidden.
  if (showId && showId === currentConfig?.spotify_upload?.show_id?.trim()) return {};
  return { show_id: showId, new_show: mode === 'new' ? getValue('cfg-spotify-new_show').trim() : '' };
}

function validateSpotifyDestination(spotify) {
  const mode = getValue('cfg-spotify-destination');
  const saved = currentConfig?.spotify_upload;
  // Allow unrelated changes to a legacy configuration. Check the ID again
  // when enabling uploads, even if the destination itself is unchanged.
  if (spotify.show_id === undefined && (!spotify.enabled || saved?.enabled)) return true;
  const showId = spotify.show_id ?? saved?.show_id?.trim() ?? '';
  let field;
  if (mode === 'existing' && !/^(?:spotify:show:)?[a-zA-Z0-9_-]+$/.test(showId)) {
    field = document.getElementById('cfg-spotify-show_id');
    setFieldError(field, 'Enter a show ID or a URI such as spotify:show:abc123.');
  } else if (mode === 'new' && !spotify.new_show) {
    field = document.getElementById('cfg-spotify-new_show');
    setFieldError(field, 'Enter a title for each new show.');
  }
  if (!field) return true;
  field.focus();
  updateConfigActions('Check the Spotify upload destination.', 'error');
  return false;
}

function updateSpotifyModeHelp() {
  const toggle = document.getElementById('cfg-spotify-auto_delete_oldest');
  const help = toggle.checked
    ? 'When full, remove the oldest Instapod upload from this Spotify show without asking. Local files stay in Instapod.'
    : 'When full, ask me in Episodes before deleting the oldest Instapod upload from this Spotify show.';
  document.getElementById('spotifyModeHelp').textContent = help + (toggle.disabled ? ' Set by the server environment.' : '');
}

let capacityVersion = 0;
async function loadSpotifyCapacity() {
  const version = ++capacityVersion;
  const card = document.getElementById('spotifyCapacity');
  card.hidden = !currentConfig?.spotify_upload?.enabled;
  if (card.hidden) return;
  const count = document.getElementById('spotifyCount');
  const meter = document.getElementById('spotifyMeter');
  const note = document.getElementById('spotifyCapacityNote');
  card.setAttribute('aria-busy', 'true');
  try {
    const r = await apiFetch('/api/spotify/capacity');
    const capacity = await r.json();
    if (!r.ok) throw new Error(capacity.error || 'Spotify unavailable');
    if (version !== capacityVersion) return capacity;
    card.hidden = !capacity.enabled;
    if (card.hidden) return;
    const full = capacity.count >= capacity.limit;
    count.textContent = capacity.count + ' / ' + capacity.limit;
    meter.hidden = false;
    meter.max = capacity.limit;
    meter.value = capacity.count;
    meter.dataset.full = String(full);
    note.textContent = capacity.issue || (!capacity.showId ? 'New show on upload'
      : (full ? 'Full' : (capacity.limit - capacity.count) + ' free') +
        (capacity.autoDelete ? ' · Auto-delete' : ' · Ask each time'));
    return capacity;
  } catch (err) {
    if (version !== capacityVersion) return;
    count.textContent = '—';
    meter.hidden = true;
    note.textContent = 'Unavailable · Check Spotify Upload';
  } finally {
    if (version === capacityVersion) card.removeAttribute('aria-busy');
  }
}

const spotifyOptions = document.getElementById('spotifyOptions');
function closeSpotifyOptions() {
  spotifyOptions.open = false;
  spotifyOptions.querySelector('summary').focus({ preventScroll: true });
}
spotifyOptions.addEventListener('keydown', event => {
  if (event.key === 'Escape' && spotifyOptions.open) closeSpotifyOptions();
});
spotifyOptions.addEventListener('click', event => {
  if (event.target.closest('button')) closeSpotifyOptions();
});
for (const name of ['click', 'focusin']) {
  document.addEventListener(name, event => {
    if (spotifyOptions.open && !spotifyOptions.contains(event.target)) spotifyOptions.open = false;
  });
}

function setSpotifyStatus(main, detail = '', variant = '') {
  const statusEl = document.getElementById('spotifyStatus');
  statusEl.classList.toggle('status-ok', variant === 'ok');
  statusEl.classList.toggle('status-error', variant === 'error');
  document.getElementById('spotifyStatusMain').textContent = main;
  document.getElementById('spotifyStatusDetail').textContent = detail;
}

const ALLOWED_SPOTIFY_AUTH_HOSTS = new Set(['accounts.spotify.com', 'saveto.spotify.com']);
let latestSpotifyStatus = null;

function normalizeSpotifyAuthUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    if (!ALLOWED_SPOTIFY_AUTH_HOSTS.has(parsed.hostname)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function setSpotifyCliBusy(busy) {
  const status = latestSpotifyStatus;
  const install = document.getElementById('spotifyInstallBtn');
  const reinstall = document.getElementById('spotifyReinstallBtn');
  document.getElementById('spotifyRefreshBtn').disabled = busy;
  document.getElementById('spotifyCheckBtn').disabled = busy;
  install.disabled = reinstall.disabled = busy || !status;
  if (!busy) {
    install.hidden = !status || (status.installed && !status.updateAvailable);
    install.textContent = status?.updateAvailable ? 'Update CLI' : 'Install CLI';
    reinstall.hidden = !status?.installed || status.updateAvailable;
    const connecting = document.getElementById('spotifyAuthPanel').classList.contains('active');
    document.getElementById('spotifyAuthBtn').hidden = connecting || !status?.installed || status.authenticated;
    document.getElementById('spotifyReconnectBtn').hidden = connecting || !status?.authenticated;
  }
}

function setSpotifyVersionDetail(message, state = '') {
  const detail = document.getElementById('spotifyVersionDetail');
  detail.textContent = message;
  detail.dataset.state = state;
}

function renderSpotifyVersion(status) {
  const version = status.installedVersion;
  document.getElementById('spotifyVersion').textContent = version ? 'v' + version : '';
  if (status.updateCheckError) {
    setSpotifyVersionDetail(status.updateCheckError, 'error');
  } else if (!status.installed) {
    setSpotifyVersionDetail(status.latestVersion ? 'Latest release ' + status.latestVersion : 'Not installed');
  } else if (!status.installedVersion) {
    setSpotifyVersionDetail('Installed version unknown. Latest release ' + status.latestVersion);
  } else if (status.updateAvailable) {
    setSpotifyVersionDetail('v' + status.latestVersion + ' available', 'available');
  } else if (status.installedVersion === status.latestVersion) {
    setSpotifyVersionDetail('Up to date');
  } else {
    setSpotifyVersionDetail('Latest release ' + status.latestVersion);
  }
}

let spotifyStatusRequest = 0;
async function loadSpotifyStatus(checkUpdates = false) {
  const request = ++spotifyStatusRequest;
  setSpotifyCliBusy(true);
  setSpotifyVersionDetail('Checking…');
  try {
    const r = await apiFetch('/api/spotify/status' + (checkUpdates ? '?checkUpdates=1' : ''));
    const status = await r.json();
    if (request !== spotifyStatusRequest) return;
    if (!r.ok) throw new Error(status.error || 'Could not check Spotify status');
    latestSpotifyStatus = status;
    renderSpotifyVersion(status);
    updateSpotifyPathHint();
    if (document.getElementById('spotifyAuthPanel').classList.contains('active')) {
      setSpotifyStatus('Connecting…');
    } else if (!status.installed) {
      setSpotifyStatus('Setup required');
    } else if (!status.authenticated) {
      setSpotifyStatus('Not connected', status.message === 'Not authenticated' ? '' : status.message);
    } else {
      setSpotifyStatus('Connected', '', 'ok');
    }
  } catch (e) {
    if (request === spotifyStatusRequest && e.message !== 'auth') {
      latestSpotifyStatus = null;
      document.getElementById('spotifyVersion').textContent = '';
      updateSpotifyPathHint();
      setSpotifyVersionDetail('Update check failed', 'error');
      setSpotifyStatus('Connection check failed', e.message || String(e), 'error');
    }
  } finally {
    if (request === spotifyStatusRequest) setSpotifyCliBusy(false);
  }
}

function updateSpotifyPathHint() {
  const status = latestSpotifyStatus;
  const hint = document.getElementById('spotifyCliPathHint');
  hint.textContent = !status?.installed ? status?.message || ''
    : status.cliPath !== currentConfig?.spotify_upload?.cli_path ? 'Using ' + status.cliPath : '';
}

async function installSpotify() {
  const btn = document.getElementById('spotifyInstallBtn');
  const shouldUpdate = latestSpotifyStatus?.installed && latestSpotifyStatus?.updateAvailable;
  btn.textContent = shouldUpdate ? 'Updating…' : 'Installing…';
  setSpotifyCliBusy(true);
  setSpotifyVersionDetail(shouldUpdate ? 'Updating CLI…' : 'Installing CLI…');
  try {
    const r = await apiFetch(shouldUpdate ? '/api/spotify/update' : '/api/spotify/install', { method: 'POST' });
    const result = await r.json();
    if (r.ok && result.ok) {
      showToast(shouldUpdate ? 'Save to Spotify updated' : 'Save to Spotify installed');
      // Installation only changes the CLI path. Keep unrelated drafts on both forms.
      if (!shouldUpdate && result.cliPath && currentConfig) {
        const path = document.getElementById('cfg-spotify-cli_path');
        if (path.value === savedFields.get(path)) path.value = result.cliPath;
        savedFields.set(path, result.cliPath);
        currentConfig.spotify_upload = { ...currentConfig.spotify_upload, cli_path: result.cliPath };
        updateConfigActions();
      }
      await loadSpotifyStatus();
    } else {
      setSpotifyVersionDetail(result.error || result.stderr || 'Unknown error', 'error');
      showToast(shouldUpdate ? 'Spotify update failed' : 'Spotify install failed', 'error');
    }
  } catch (e) {
    setSpotifyVersionDetail(e.message || String(e), 'error');
    showToast(shouldUpdate ? 'Spotify update failed' : 'Spotify install failed', 'error');
  } finally {
    setSpotifyCliBusy(false);
  }
}

async function startSpotifyAuth() {
  const btn = document.getElementById('spotifyAuthBtn');
  const reconnect = document.getElementById('spotifyReconnectBtn');
  const panel = document.getElementById('spotifyAuthPanel');
  const authLink = document.getElementById('spotifyAuthUrl');
  btn.disabled = reconnect.disabled = true;
  setSpotifyStatus('Connecting…');
  try {
    const r = await apiFetch('/api/spotify/auth/start', { method: 'POST' });
    const result = await r.json();
    const hasAuthUrl = typeof result.authUrl === 'string' && result.authUrl.length > 0;
    const authUrl = normalizeSpotifyAuthUrl(result.authUrl);
    if (r.ok && result.ok && authUrl) {
      authLink.href = authUrl;
      btn.hidden = reconnect.hidden = true;
      panel.classList.add('active');
      setSpotifyStatus('Connecting…');
      authLink.focus();
    } else {
      const authUrlError = hasAuthUrl ? 'Invalid auth URL returned' : 'No auth URL returned';
      setSpotifyStatus('Connection failed', result.error || result.output || authUrlError, 'error');
      showToast('Spotify auth failed', 'error');
    }
  } catch (e) {
    setSpotifyStatus('Connection failed', e.message || String(e), 'error');
    showToast('Spotify auth failed', 'error');
  } finally {
    btn.disabled = reconnect.disabled = false;
  }
}

async function completeSpotifyAuth() {
  const btn = document.getElementById('spotifyCompleteAuthBtn');
  const panel = document.getElementById('spotifyAuthPanel');
  const redirectUrl = getValue('spotifyRedirectUrl');
  btn.innerHTML = '<span class="spinner"></span> Completing...';
  btn.disabled = true;
  try {
    const r = await apiFetch('/api/spotify/auth/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirectUrl }),
    });
    const result = await r.json();
    if (r.ok && result.ok) {
      panel.classList.remove('active');
      setValue('spotifyRedirectUrl', '');
      showToast('Spotify authenticated');
      loadSpotifyCapacity();
      await loadSpotifyStatus();
    } else {
      setSpotifyStatus('Connection failed', result.error || result.output || 'Unknown error', 'error');
      showToast('Spotify auth failed', 'error');
    }
  } catch (e) {
    setSpotifyStatus('Connection failed', e.message || String(e), 'error');
    showToast('Spotify auth failed', 'error');
  } finally {
    btn.innerHTML = 'Complete Auth';
    btn.disabled = false;
  }
}

async function cancelSpotifyAuth() {
  try {
    await apiFetch('/api/spotify/auth/cancel', { method: 'POST' });
  } catch {}
  const panel = document.getElementById('spotifyAuthPanel');
  if (panel) panel.classList.remove('active');
  setValue('spotifyRedirectUrl', '');
  loadSpotifyStatus();
}

// ── Config form ──
let ttsPreviewUrl = null;
let ttsPreviewController = null;
let ttsModelsController = null;
let ttsModelsSourceValue = '';

function setTtsSuggestions(id, values) {
  const options = values.map(value => {
    const option = document.createElement('option');
    option.value = value;
    return option;
  });
  document.getElementById(id).replaceChildren(...options);
}

function ttsModelsSource() {
  return JSON.stringify([getValue('cfg-tts-provider'), getValue('cfg-tts-openai-api_base').trim(), getValue('cfg-tts-openai-api_key').trim()]);
}

function syncTtsModelsSource() {
  const source = ttsModelsSource();
  if (source === ttsModelsSourceValue) return;
  ttsModelsSourceValue = source;
  if (ttsModelsController) ttsModelsController.abort();
  ttsModelsController = null;
  setTtsSuggestions('tts-model-suggestions', [DEFAULT_OPENAI_TTS.model, 'gpt-realtime-2.1-mini']);
  document.getElementById('tts-models-status').textContent = 'Fetch models from your service, or enter a name.';
  const button = document.getElementById('tts-fetch-models-btn');
  button.disabled = false;
  button.textContent = 'Fetch models';
}

function openAiVoiceKey(mode, model) {
  return mode === 'speech' && ['tts-1', 'tts-1-hd'].includes(model.trim()) ? 'tts-1' : mode;
}

function updateTtsVoiceSuggestions() {
  const mode = getValue('cfg-tts-openai-api_mode');
  const speech = mode === 'speech';
  const key = openAiVoiceKey(mode, getValue('cfg-tts-openai-model'));
  setTtsSuggestions('tts-voice-suggestions', TTS_VOICE_SUGGESTIONS[key]);
  document.getElementById('tts-voice-help').textContent = 'Documented OpenAI voices for ' + (key === 'tts-1' ? 'tts-1 / tts-1-hd' : speech ? 'Speech API' : mode === 'realtime' ? 'Realtime' : 'Audio Chat') + '. Custom voice names are also allowed; verify them with Test connection & voice.';
}

async function fetchTtsModels() {
  syncTtsModelsSource();
  if (ttsModelsController) ttsModelsController.abort();
  const controller = new AbortController();
  ttsModelsController = controller;
  const source = ttsModelsSource();
  const button = document.getElementById('tts-fetch-models-btn');
  const status = document.getElementById('tts-models-status');
  button.disabled = true;
  button.textContent = 'Fetching...';
  status.textContent = 'Fetching model names...';
  try {
    const r = await apiFetch('/api/tts/models', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
      body: JSON.stringify({ tts: { openai: { api_base: getValue('cfg-tts-openai-api_base').trim(), api_key: getValue('cfg-tts-openai-api_key').trim() } } }),
    });
    const data = await r.json();
    if (controller.signal.aborted || source !== ttsModelsSource()) return;
    if (!r.ok) throw new Error(data.error || 'Could not fetch models. Enter a model manually.');
    if (!Array.isArray(data.models)) throw new Error('Invalid model list. Enter a model manually.');
    setTtsSuggestions('tts-model-suggestions', data.models);
    status.textContent = data.models.length
      ? 'Fetched ' + data.models.length + ' models. The list may include models without audio support. Type to filter, then use Test connection & voice.'
      : 'No models returned. Your selection is unchanged; you can enter a model manually.';
  } catch (e) {
    if (!controller.signal.aborted && source === ttsModelsSource()) status.textContent = e.message || 'Could not fetch models. Enter a model manually.';
  } finally {
    if (ttsModelsController === controller) {
      ttsModelsController = null;
      button.disabled = false;
      button.textContent = 'Fetch models';
    }
  }
}

function setTtsCheckStatus(state, title, detail = '') {
  const status = document.getElementById('tts-preview-status');
  status.dataset.state = state;
  const heading = document.createElement('span');
  heading.className = 'tts-check-title';
  heading.textContent = title;
  status.replaceChildren(heading);
  if (detail) {
    const description = document.createElement('span');
    description.className = 'tts-check-detail';
    description.textContent = detail;
    status.appendChild(description);
  }
}

function clearTtsPreview() {
  if (ttsPreviewController) ttsPreviewController.abort();
  ttsPreviewController = null;
  const audio = document.getElementById('tts-preview-audio');
  audio.pause();
  audio.removeAttribute('src');
  audio.style.display = 'none';
  if (ttsPreviewUrl) URL.revokeObjectURL(ttsPreviewUrl);
  ttsPreviewUrl = null;
  setTtsCheckStatus('untested', 'Not tested', 'Test the connection and voice for the current settings.');
}

function changeTtsApiMode() {
  const mode = getValue('cfg-tts-openai-api_mode');
  const model = document.getElementById('cfg-tts-openai-model');
  if (mode === 'realtime' && (!model.value.trim() || model.value === DEFAULT_OPENAI_TTS.model)) model.value = 'gpt-realtime-2.1-mini';
  if (mode === 'audio-chat' && model.value === 'gpt-realtime-2.1-mini') model.value = DEFAULT_OPENAI_TTS.model;
  updateTtsFields();
}

function updateTtsFields() {
  syncTtsModelsSource();
  updateTtsVoiceSuggestions();
  const openai = getValue('cfg-tts-provider') === 'openai';
  const speech = getValue('cfg-tts-openai-api_mode') === 'speech';
  const realtime = getValue('cfg-tts-openai-api_mode') === 'realtime';
  document.getElementById('tts-edge-fields').style.display = openai ? 'none' : '';
  document.getElementById('tts-openai-fields').style.display = openai ? '' : 'none';
  document.getElementById('tts-speed-field').style.display = speech || realtime ? '' : 'none';
  document.getElementById('cfg-tts-openai-speed').max = realtime ? '1.5' : '4';
  document.getElementById('tts-speed-help').textContent = realtime ? 'Realtime supports 0.25–1.5 (default 1.0).' : 'Speech API supports 0.25–4.0 (default 1.0).';
  document.getElementById('cfg-tts-openai-model').placeholder = realtime ? 'gpt-realtime-2.1-mini' : speech ? "Your service's speech model" : DEFAULT_OPENAI_TTS.model;
  document.getElementById('tts-narration-help').style.display = speech ? 'none' : '';
  document.getElementById('tts-mode-help').textContent = speech
    ? 'Enter a speech model supported by your service. gpt-audio-1.5 uses Audio Chat mode. OpenAI Speech models shut down on January 6, 2027.'
    : realtime ? 'Use gpt-realtime-2.1-mini or a compatible Realtime model. Connects through /realtime using WebSocket; the server needs FFmpeg to produce MP3. One voice is used for all languages.'
    : 'Use an audio-capable chat model, such as gpt-audio-1.5. One voice is used for all languages.';
  clearFieldErrors(ttsSettings);
  clearTtsPreview();
}

function getTtsFormConfig() {
  return {
    provider: getValue('cfg-tts-provider'),
    voice: getValue('cfg-tts-voice'),
    rate: getValue('cfg-tts-rate'),
    pitch: getValue('cfg-tts-pitch'),
    openai: {
      api_mode: getValue('cfg-tts-openai-api_mode'),
      api_base: getValue('cfg-tts-openai-api_base').trim(),
      api_key: getValue('cfg-tts-openai-api_key').trim(),
      model: getValue('cfg-tts-openai-model').trim(),
      voice: getValue('cfg-tts-openai-voice').trim(),
      instructions: getValue('cfg-tts-openai-instructions'),
      speed: Number(getValue('cfg-tts-openai-speed')),
    },
  };
}

async function previewTts() {
  const btn = document.getElementById('tts-preview-btn');
  clearTtsPreview();
  clearFieldErrors(ttsSettings);
  const textField = document.getElementById('tts-preview-text');
  const text = textField.value;
  if (!text.trim() || text.length > textField.maxLength) {
    setFieldError(textField, 'Enter preview text between 1 and 500 characters.');
    textField.focus();
    return;
  }
  btn.disabled = true;
  btn.textContent = 'Testing connection...';
  const controller = new AbortController();
  ttsPreviewController = controller;
  const config = getTtsFormConfig();
  setTtsCheckStatus('checking', 'Checking connection and voice...', 'Generating a short audio sample with the current settings.');
  try {
    const r = await apiFetch('/api/tts/preview', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({ text, tts: config }),
    });
    if (!r.ok) {
      const data = await r.json().catch(() => ({}));
      if (controller.signal.aborted) return;
      const validation = showFieldErrors(data, path => path === 'text' ? 'tts-preview-text' : 'cfg-' + path.replaceAll('.', '-'));
      if (validation) {
        setTtsCheckStatus('failed', 'Check your preview settings', validation);
        return;
      }
      throw new Error(data.error || 'The TTS connection test failed.');
    }
    const blob = await r.blob();
    if (controller.signal.aborted) return;
    ttsPreviewUrl = URL.createObjectURL(blob);
    const audio = document.getElementById('tts-preview-audio');
    audio.src = ttsPreviewUrl;
    audio.style.display = '';
    const checkedAt = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const target = config.provider === 'openai'
      ? 'OpenAI / compatible · ' + config.openai.model + ' · ' + config.openai.voice
      : 'Edge TTS · ' + config.voice;
    setTtsCheckStatus('verified', '✓ Connection and voice verified', target + ' · Tested at ' + checkedAt + '. Audio received successfully. Press play to listen.');
  } catch (e) {
    if (!controller.signal.aborted) {
      setTtsCheckStatus('failed', 'Connection test failed', e.message || 'Could not contact the TTS service. Check the API settings and try again.');
    }
  } finally {
    if (ttsPreviewController === controller) ttsPreviewController = null;
    btn.disabled = false;
    btn.textContent = 'Test connection & voice';
  }
}

ttsSettings.addEventListener('input', event => {
  clearEditedFieldError(event);
  clearTtsPreview();
  syncTtsModelsSource();
  updateTtsVoiceSuggestions();
});

const configMenu = document.getElementById('configMenu');
const configSections = document.getElementById('configSections');
const configFeedback = document.getElementById('configFeedback');
const savedFields = new Map();

function jumpToConfig(headingId) {
  configMenu.setAttribute('aria-expanded', 'false');
  if (!configPanel.classList.contains('active')) switchTab('config');
  const heading = document.getElementById(headingId);
  heading.focus({ preventScroll: true });
  heading.scrollIntoView({ block: 'start' });
}

configMenu.addEventListener('click', () => {
  configMenu.setAttribute('aria-expanded', String(configMenu.getAttribute('aria-expanded') !== 'true'));
});
configSections.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (button) jumpToConfig(button.getAttribute('aria-controls'));
});
configPanel.addEventListener('focusin', event => {
  if (event.target.closest('.card') && event.target.matches(':focus-visible')) {
    event.target.scrollIntoView({ block: 'nearest' });
  }
});
configPanel.addEventListener('keydown', event => {
  if (event.key === 'Escape' && configMenu.getAttribute('aria-expanded') === 'true') {
    configMenu.setAttribute('aria-expanded', 'false');
    configMenu.focus();
  }
});
for (const name of ['click', 'focusin']) {
  document.addEventListener(name, event => {
    if (configMenu.getAttribute('aria-expanded') === 'true' && !configMenu.parentElement.contains(event.target)) {
      configMenu.setAttribute('aria-expanded', 'false');
    }
  });
}

function configFieldValue(field) {
  return field.type === 'checkbox' ? field.checked : field.value;
}

function configHasChanges(prefix = 'cfg-') {
  for (const [field, value] of savedFields) {
    // Keep drafts while switching destinations, but ignore inactive fields.
    if (field.disabled && field.id.startsWith('cfg-spotify-')) continue;
    if (field.id.startsWith(prefix) && configFieldValue(field) !== value) return true;
  }
  return false;
}

function updateConfigActions(message, state = '') {
  const changed = configHasChanges();
  const busy = state === 'busy';
  document.getElementById('saveBtn').disabled = busy || !changed;
  const discard = document.getElementById('discardConfigBtn');
  discard.disabled = busy || (!changed && state !== 'error');
  discard.textContent = changed || state !== 'error' ? 'Discard' : 'Reload';
  configFeedback.dataset.state = state || (changed ? 'dirty' : 'clean');
  const text = message || (changed ? 'Unsaved changes' : 'No changes');
  if (text !== configFeedback.textContent) configFeedback.textContent = text;
  updateRunControls();
}

for (const name of ['input', 'change']) {
  configPanel.addEventListener(name, event => {
    if (savedFields.has(event.target)) updateConfigActions();
  });
}

// The two editors share a server document. Refreshing it repopulates both forms.
function setEditorsBusy(busy) {
  setupPanel.inert = busy;
  for (const control of configPanel.querySelectorAll('.card, .config-actions button')) control.inert = busy;
}

async function discardConfig() {
  if (configHasChanges('setup-')) {
    if (!confirm('Discard all unsaved changes in Configuration and Setup?')) return;
  } else if (configHasChanges() && !confirm('Discard all unsaved configuration changes?')) return;
  updateConfigActions('Reloading…', 'busy');
  if (await loadConfig()) {
    updateConfigActions('Settings reloaded', 'saved');
    updateSetupGuide();
    updateRunControls();
  }
}

async function loadConfig() {
  setEditorsBusy(true);
  try {
    const r = await apiFetch('/api/config');
    if (!r.ok) throw new Error('Failed to load configuration');
    currentConfig = await r.json();
    if (libraryRefresh.updated && !episodesById.size) renderEpisodeList();
    clearFieldErrors(configPanel);
    clearFieldErrors(setupPanel);
    document.getElementById('setupSaveResult').textContent = '';
    for (const prefix of connectionTests.keys()) invalidateConnectionTest(prefix);
    populateForm(currentConfig);
    savedFields.clear();
    for (const field of setupPanel.querySelectorAll('input')) savedFields.set(field, field.value);
    for (const field of configPanel.querySelectorAll('[id^="cfg-"]:is(input, select, textarea)')) {
      savedFields.set(field, configFieldValue(field));
    }
    updateConfigActions();
    loadSpotifyCapacity();
    return currentConfig;
  } catch (e) {
    updateConfigActions('Could not load configuration.', 'error');
    document.getElementById('setupSaveResult').textContent = 'Could not load settings. Retry in Configuration.';
    showToast('Could not load settings. Retry in Configuration.', 'error');
    return null;
  } finally {
    setEditorsBusy(false);
  }
}

function resetTranslationPrompts() {
  invalidateConnectionTest('cfg-translation-');
  setValue('cfg-translation-title_prompt', DEFAULT_TITLE_PROMPT);
  setValue('cfg-translation-text_prompt', DEFAULT_TEXT_PROMPT);
  updateConfigActions();
  showToast('Prompts reset to defaults (not yet saved)');
}

const FIXED_SCHEDULE_PRESETS = [
  '*/5 * * * *',
  '*/15 * * * *',
  '*/30 * * * *',
  '0 * * * *',
  '0 */6 * * *',
];

function cronFromDailyTime(timeValue) {
  const parts = String(timeValue || '08:00').split(':');
  const rawHour = Number.parseInt(parts[0], 10);
  const rawMinute = Number.parseInt(parts[1], 10);
  const hour = Number.isFinite(rawHour) ? Math.min(23, Math.max(0, rawHour)) : 8;
  const minute = Number.isFinite(rawMinute) ? Math.min(59, Math.max(0, rawMinute)) : 0;
  return String(minute) + ' ' + String(hour) + ' * * *';
}

function parseDailyCron(cronExpr) {
  const match = String(cronExpr || '').trim().match(/^([0-5]?\d)\s+([01]?\d|2[0-3])\s+\*\s+\*\s+\*$/);
  if (!match) return null;
  const minute = Number.parseInt(match[1], 10);
  const hour = Number.parseInt(match[2], 10);
  return String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0');
}

function getSchedulePresetHint(preset) {
  switch (preset) {
    case '*/5 * * * *':
      return 'Runs every 5 minutes.';
    case '*/15 * * * *':
      return 'Runs every 15 minutes.';
    case '*/30 * * * *':
      return 'Runs every 30 minutes.';
    case '0 * * * *':
      return 'Runs every hour on the hour.';
    case '0 */6 * * *':
      return 'Runs every 6 hours.';
    case 'daily':
      return 'Runs once per day at the selected time.';
    default:
      return 'Custom cron mode. Example: */30 * * * *';
  }
}

function onSchedulePresetChange() {
  const preset = getValue('cfg-schedule-preset');
  const cronEl = document.getElementById('cfg-schedule-cron');
  const dailyGroup = document.getElementById('cfg-schedule-daily-group');
  const helpEl = document.getElementById('cfg-schedule-help');
  if (!cronEl || !dailyGroup || !helpEl) return;

  if (preset === 'custom') {
    dailyGroup.style.display = 'none';
    cronEl.readOnly = false;
    helpEl.textContent = getSchedulePresetHint(preset);
    return;
  }

  cronEl.readOnly = true;

  if (preset === 'daily') {
    dailyGroup.style.display = '';
    cronEl.value = cronFromDailyTime(getValue('cfg-schedule-daily-time'));
    helpEl.textContent = getSchedulePresetHint(preset);
    return;
  }

  dailyGroup.style.display = 'none';
  cronEl.value = preset;
  helpEl.textContent = getSchedulePresetHint(preset);
}

function onScheduleCronInput() {
  const presetEl = document.getElementById('cfg-schedule-preset');
  if (!presetEl) return;
  if (presetEl.value !== 'custom') {
    presetEl.value = 'custom';
    onSchedulePresetChange();
  }
}

function syncScheduleUiFromCron(cronExpr) {
  const normalized = String(cronExpr || '').trim() || '*/30 * * * *';
  setValue('cfg-schedule-cron', normalized);

  const presetEl = document.getElementById('cfg-schedule-preset');
  if (!presetEl) return;

  if (FIXED_SCHEDULE_PRESETS.includes(normalized)) {
    presetEl.value = normalized;
    onSchedulePresetChange();
    return;
  }

  const dailyTime = parseDailyCron(normalized);
  if (dailyTime) {
    presetEl.value = 'daily';
    setValue('cfg-schedule-daily-time', dailyTime);
    onSchedulePresetChange();
    return;
  }

  presetEl.value = 'custom';
  onSchedulePresetChange();
  setValue('cfg-schedule-cron', normalized);
}

function populateForm(c) {
  setValue('setup-instapaper-username', c.instapaper?.username);
  setValue('setup-instapaper-password', c.instapaper?.password);
  setValue('setup-instapaper-consumer_key', c.instapaper?.consumer_key);
  setValue('setup-instapaper-consumer_secret', c.instapaper?.consumer_secret);
  setValue('setup-translation-api_base', c.translation?.api_base);
  setValue('setup-translation-api_key', c.translation?.api_key);
  setValue('setup-translation-model', c.translation?.model);
  setValue('setup-translation-target_language', c.translation?.target_language);
  setValue('setup-server-base_url', c.server?.base_url);
  setValue('setup-feed-title', c.feed?.title);
  setValue('setup-feed-author', c.feed?.author);
  setValue('setup-feed-description', c.feed?.description);
  setValue('setup-feed-language', c.feed?.language);

  setValue('cfg-instapaper-username', c.instapaper?.username);
  setValue('cfg-instapaper-password', c.instapaper?.password);
  setValue('cfg-instapaper-consumer_key', c.instapaper?.consumer_key);
  setValue('cfg-instapaper-consumer_secret', c.instapaper?.consumer_secret);
  setValue('cfg-filters-tags', (c.filters?.tags || []).join(', '));
  setValue('cfg-translation-api_base', c.translation?.api_base);
  setValue('cfg-translation-api_key', c.translation?.api_key);
  setValue('cfg-translation-model', c.translation?.model);
  setValue('cfg-translation-target_language', c.translation?.target_language);
  setValue('cfg-translation-title_prompt', c.translation?.title_prompt ?? DEFAULT_TITLE_PROMPT);
  setValue('cfg-translation-text_prompt', c.translation?.text_prompt ?? DEFAULT_TEXT_PROMPT);
  setValue('cfg-tts-voice', c.tts?.voice);
  setValue('cfg-tts-rate', c.tts?.rate);
  setValue('cfg-tts-pitch', c.tts?.pitch);
  setValue('cfg-tts-provider', c.tts?.provider ?? 'edge-tts');
  const openaiTts = { ...DEFAULT_OPENAI_TTS, ...c.tts?.openai };
  for (const [key, value] of Object.entries(openaiTts)) setValue('cfg-tts-openai-' + key, value);
  updateTtsFields();
  setChecked('cfg-spotify-enabled', c.spotify_upload?.enabled);
  syncSpotifyFilter();
  setValue('cfg-spotify-cli_path', c.spotify_upload?.cli_path);
  updateSpotifyPathHint();
  setValue('cfg-spotify-language', c.spotify_upload?.language);
  setValue('cfg-spotify-show_id', c.spotify_upload?.show_id);
  setValue('cfg-spotify-new_show', c.spotify_upload?.new_show);
  setValue('cfg-spotify-destination', c.spotify_upload?.show_id?.trim() ? 'existing'
    : c.spotify_upload?.new_show?.trim() ? 'new' : 'latest');
  updateSpotifyDestination();
  setValue('cfg-spotify-summary', c.spotify_upload?.summary);
  setValue('cfg-spotify-image_path', c.spotify_upload?.image_path);
  setChecked('cfg-spotify-wait_for_ready', c.spotify_upload?.wait_for_ready);
  setValue('cfg-spotify-episode_limit', c.spotify_upload?.episode_limit ?? 60);
  setChecked('cfg-spotify-auto_delete_oldest', c.spotify_upload?.auto_delete_oldest);
  updateSpotifyModeHelp();
  syncScheduleUiFromCron(c.schedule?.cron);
  setValue('cfg-schedule-max_articles_per_run', c.schedule?.max_articles_per_run ?? 10);
  setValue('cfg-server-port', c.server?.port);
  setValue('cfg-server-base_url', c.server?.base_url);
  setValue('cfg-feed-title', c.feed?.title);
  setValue('cfg-feed-author', c.feed?.author);
  setValue('cfg-feed-description', c.feed?.description);
  setValue('cfg-feed-language', c.feed?.language);
  setValue('cfg-feed-image', c.feed?.image);
  setChecked('cfg-feed-access-enabled', c.feed_access?.enabled);
  setValue('cfg-feed-access-token', c.feed_access?.token);
  updateFeedAccessPreview();
  setValue('cfg-admin-password', c.admin?.password);
  const cidrsEl = document.getElementById('cfg-admin-cidrs');
  if (cidrsEl) cidrsEl.value = (c.admin?.allowed_cidrs || []).join('\n');
}

function setValue(id, val) {
  const el = document.getElementById(id);
  if (el) el.value = val ?? '';
}
function getValue(id) {
  const el = document.getElementById(id);
  return el ? el.value : '';
}
function setChecked(id, val) {
  const el = document.getElementById(id);
  if (el) el.checked = Boolean(val);
}
function getChecked(id) {
  const el = document.getElementById(id);
  return Boolean(el && el.checked);
}

function getFeedAccessPreviewUrl() {
  const baseUrl = getValue('cfg-server-base_url').trim().replace(/\/$/, '');
  const enabled = getChecked('cfg-feed-access-enabled');
  const token = getValue('cfg-feed-access-token').trim();

  if (!baseUrl) {
    return '';
  }
  if (!enabled) {
    return baseUrl + '/feed';
  }
  return baseUrl + '/' + (token || '<token>') + '/feed';
}

function updateFeedAccessPreview() {
  setValue('cfg-feed-access-preview', getFeedAccessPreviewUrl());
  syncFeedActions();
}

function generateFeedAccessToken() {
  if (!window.crypto || !window.crypto.getRandomValues) {
    showToast('Browser crypto is not available', 'error');
    return;
  }

  const bytes = new Uint8Array(32);
  window.crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const token = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');

  setValue('cfg-feed-access-token', token);
  setChecked('cfg-feed-access-enabled', true);
  updateFeedAccessPreview();
  updateConfigActions();
  showToast('New feed token generated. After saving, update podcast player subscriptions; current feed URLs will stop working.', 'warning', 7000);
}

// The server publishes the URL. Only offer it when the saved settings agree with that snapshot.
function savedFeedUrl() {
  const url = onboardingStatus?.feedUrl;
  const base = currentConfig?.server?.base_url?.replace(/\/$/, '');
  const access = currentConfig?.feed_access;
  if (!url || !base || !/^https?:\/\//i.test(base) || /[?#\s\\]/.test(base)) return '';
  try {
    const parsed = new URL(base);
    if (parsed.username || parsed.password) return '';
  } catch {
    return '';
  }
  if (access?.enabled && !/^[A-Za-z0-9_-]{16,128}$/.test(access.token || '')) return '';
  const path = access?.enabled ? '/' + access.token + '/feed' : '/feed';
  return url === base + path ? url : '';
}

const subscribeDialog = document.getElementById('subscribeDialog');
const feedCopyStatus = document.getElementById('feedCopyStatus');
const manualFeedUrl = document.getElementById('manualFeedUrl');

function syncFeedActions() {
  const url = savedFeedUrl();
  document.getElementById('subscribeFeed').hidden = !url;
  const canCopyPreview = Boolean(url && url === getFeedAccessPreviewUrl());
  document.getElementById('copyPreviewFeed').disabled = !canCopyPreview;
  document.getElementById('feedPreviewHint').textContent = canCopyPreview ? ''
    : 'Finish and save your feed settings before copying the URL.';
  if (subscribeDialog.open && (!url || (manualFeedUrl.value && manualFeedUrl.value !== url))) {
    subscribeDialog.close();
  }
}

function openSubscription() {
  if (!savedFeedUrl()) return;
  document.getElementById('feedAccessNotice').textContent = currentConfig.feed_access?.enabled
    ? 'Keep this link private. It includes a token that gives anyone with the link access to your audio.'
    : 'Token protection is off. Anyone who can reach your server can listen.';
  subscribeDialog.showModal();
}

subscribeDialog.addEventListener('close', () => {
  for (const guide of subscribeDialog.querySelectorAll('details')) guide.open = false;
  feedCopyStatus.textContent = '';
  manualFeedUrl.value = '';
  document.getElementById('manualFeed').hidden = true;
});

async function copyFeedUrl() {
  const url = savedFeedUrl();
  const inDialog = subscribeDialog.open;
  if (!url || (!inDialog && url !== getFeedAccessPreviewUrl())) return;
  try {
    await navigator.clipboard.writeText(url);
    if (!inDialog) showToast('Feed URL copied');
    else if (subscribeDialog.open) feedCopyStatus.textContent = 'Feed URL copied. Paste it into your podcast app.';
  } catch {
    if (url !== savedFeedUrl()) return;
    if (inDialog) {
      if (!subscribeDialog.open) return;
      feedCopyStatus.textContent = 'Copy the selected URL manually.';
      document.getElementById('manualFeed').hidden = false;
      manualFeedUrl.value = url;
      manualFeedUrl.focus();
      manualFeedUrl.select();
    } else if (url === getFeedAccessPreviewUrl()) {
      showToast('Copy the selected URL manually.', 'warning');
      document.getElementById('cfg-feed-access-preview').select();
    }
  }
}

setupPanel.addEventListener('focusin', event => {
  if (event.target.closest('.setup-section') && event.target.matches(':focus-visible')) {
    event.target.scrollIntoView({ block: 'nearest' });
  }
});
setupPanel.addEventListener('input', () => {
  updateSetupGuide();
  updateRunControls();
});

function buildSetupConfigUpdate() {
  return {
    instapaper: {
      username: getValue('setup-instapaper-username'),
      password: getValue('setup-instapaper-password'),
      consumer_key: getValue('setup-instapaper-consumer_key'),
      consumer_secret: getValue('setup-instapaper-consumer_secret'),
    },
    translation: {
      api_base: getValue('setup-translation-api_base'),
      api_key: getValue('setup-translation-api_key'),
      model: getValue('setup-translation-model'),
      target_language: getValue('setup-translation-target_language'),
      skip_if_same: currentConfig?.translation?.skip_if_same ?? true,
      title_prompt: currentConfig?.translation?.title_prompt ?? DEFAULT_TITLE_PROMPT,
      text_prompt: currentConfig?.translation?.text_prompt ?? DEFAULT_TEXT_PROMPT,
    },
    server: {
      port: currentConfig?.server?.port ?? 8080,
      base_url: getValue('setup-server-base_url'),
    },
    feed: {
      title: getValue('setup-feed-title'),
      description: getValue('setup-feed-description'),
      language: getValue('setup-feed-language'),
      author: getValue('setup-feed-author'),
      image: currentConfig?.feed?.image || undefined,
    },
  };
}

async function saveSetupForm() {
  if (configHasChanges() && !confirm('Saving setup will discard unsaved changes in Configuration. Continue?')) return;
  const btn = document.getElementById('setupSaveBtn');
  const result = document.getElementById('setupSaveResult');
  btn.dataset.saving = 'true';
  const fields = setupPanel.querySelectorAll('input');
  for (const field of fields) field.readOnly = true;
  clearFieldErrors(setupPanel);
  result.textContent = '';
  btn.innerHTML = '<span class="spinner"></span> Saving...';
  btn.disabled = true;
  try {
    setEditorsBusy(true);
    const r = await apiFetch('/api/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildSetupConfigUpdate()),
    }).finally(() => setEditorsBusy(false));
    if (r.ok) {
      showToast('Setup saved');
      await loadConfig();
      await loadOnboardingStatus();
      if (setupPanel.classList.contains('active')) updateSetupGuide(true);
    } else {
      const data = await r.json().catch(() => ({}));
      result.textContent = showFieldErrors(data, setupFieldId) || data.error || 'Failed to save setup.';
    }
  } catch (e) {
    if (e.message !== 'auth') result.textContent = 'Network error. Try saving again.';
  } finally {
    delete btn.dataset.saving;
    for (const field of fields) field.readOnly = false;
    if (result.textContent && !setupPanel.querySelector('[aria-invalid="true"]')) {
      result.scrollIntoView({ block: 'nearest' });
    }
    updateSetupGuide();
    updateRunControls();
  }
}

// Keep each test tied to the editor and service that issued it. Never retain credentials.
const connectionTests = new Map();

function invalidateConnectionTest(prefix) {
  const test = connectionTests.get(prefix);
  if (!test) return;
  connectionTests.delete(prefix);
  test.btn.disabled = false;
  test.btn.textContent = test.label;
  test.result.dataset.state = 'changed';
  test.result.textContent = 'Settings changed. Test again to verify this connection.';
}

for (const panel of [setupPanel, configPanel]) {
  const invalidate = event => {
    const [editor, service] = event.target.id.split('-');
    invalidateConnectionTest(editor + '-' + service + '-');
  };
  panel.addEventListener('input', invalidate);
  panel.addEventListener('change', invalidate);
}

function testInstapaper() { return runConnectionTest('setup', 'instapaper'); }
function testTranslation() { return runConnectionTest('setup', 'translation'); }
function testCfgInstapaper() { return runConnectionTest('cfg', 'instapaper'); }
function testCfgTranslation() { return runConnectionTest('cfg', 'translation'); }

async function runConnectionTest(editor, service) {
  const prefix = editor + '-' + service + '-';
  const name = service === 'instapaper' ? 'Instapaper' : 'Translation';
  const id = editor + name + 'Test';
  const btn = document.getElementById(id + 'Btn');
  const result = document.getElementById(id + 'Result');
  const panel = editor === 'setup' ? setupPanel : configPanel;
  const settings = {};
  for (const field of panel.querySelectorAll('[id^="' + prefix + '"]:is(input, textarea)')) {
    if (field.hasAttribute('aria-invalid')) setFieldError(field, '');
    settings[field.id.slice(prefix.length)] = field.value;
  }
  const test = { btn, result, label: 'Test ' + name };
  connectionTests.set(prefix, test);
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> Testing...';
  result.dataset.state = 'testing';
  result.textContent = 'Testing...';
  try {
    const r = await apiFetch('/api/onboarding/test/' + service, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [service]: settings }),
    });
    const data = await r.json();
    if (connectionTests.get(prefix) !== test) return;
    if (r.ok && data.ok) {
      const message = service === 'instapaper' ? 'Instapaper authentication succeeded' : 'Translation API responded';
      result.dataset.state = 'success';
      result.textContent = message + (data.preview ? ': ' + data.preview : '');
    } else {
      result.dataset.state = 'error';
      result.textContent = showFieldErrors(data, editor === 'setup' ? setupFieldId : cfgFieldId) || data.error || 'Test failed';
    }
  } catch (e) {
    if (connectionTests.get(prefix) !== test || e.message === 'auth') return;
    result.dataset.state = 'error';
    result.textContent = e.message || 'Network error';
  } finally {
    if (connectionTests.get(prefix) === test) {
      btn.disabled = false;
      btn.textContent = test.label;
    }
  }
}

function buildConfigFormUpdate() {
  const tags = getValue('cfg-filters-tags')
    .split(',')
    .map(t => t.trim())
    .filter(Boolean);
  onSchedulePresetChange();
  const cronExpr = getValue('cfg-schedule-cron').trim() || '*/30 * * * *';

  return {
    instapaper: {
      username: getValue('cfg-instapaper-username'),
      password: getValue('cfg-instapaper-password'),
      consumer_key: getValue('cfg-instapaper-consumer_key'),
      consumer_secret: getValue('cfg-instapaper-consumer_secret'),
    },
    filters: { tags },
    translation: {
      api_base: getValue('cfg-translation-api_base'),
      api_key: getValue('cfg-translation-api_key'),
      model: getValue('cfg-translation-model'),
      target_language: getValue('cfg-translation-target_language'),
      skip_if_same: currentConfig?.translation?.skip_if_same ?? true,
      title_prompt: getValue('cfg-translation-title_prompt'),
      text_prompt: getValue('cfg-translation-text_prompt'),
    },
    tts: getTtsFormConfig(),
    spotify_upload: {
      enabled: getChecked('cfg-spotify-enabled'),
      cli_path: getValue('cfg-spotify-cli_path') || 'save-to-spotify',
      ...spotifyDestinationUpdate(),
      language: getValue('cfg-spotify-language') || currentConfig?.feed?.language || 'sv',
      summary: getValue('cfg-spotify-summary'),
      image_path: getValue('cfg-spotify-image_path') || undefined,
      wait_for_ready: getChecked('cfg-spotify-wait_for_ready'),
      episode_limit: Number(getValue('cfg-spotify-episode_limit')),
      auto_delete_oldest: getChecked('cfg-spotify-auto_delete_oldest'),
    },
    schedule: {
      cron: cronExpr,
      max_articles_per_run: Number(getValue('cfg-schedule-max_articles_per_run')),
    },
    server: {
      port: parseInt(getValue('cfg-server-port'), 10) || 8080,
      base_url: getValue('cfg-server-base_url'),
    },
    feed: {
      title: getValue('cfg-feed-title'),
      description: getValue('cfg-feed-description'),
      language: getValue('cfg-feed-language'),
      author: getValue('cfg-feed-author'),
      image: getValue('cfg-feed-image') || undefined,
    },
    feed_access: {
      enabled: getChecked('cfg-feed-access-enabled'),
      token: getValue('cfg-feed-access-token').trim(),
    },
    admin: {
      password: getValue('cfg-admin-password'),
      allowed_cidrs: document.getElementById('cfg-admin-cidrs').value
        .split('\n').map(s => s.trim()).filter(Boolean),
    },
    data_dir: currentConfig?.data_dir ?? '/data',
  };
}

async function saveConfigForm() {
  if (configFeedback.dataset.state === 'busy') return;
  clearFieldErrors(configPanel);
  const update = buildConfigFormUpdate();
  if (!validateSpotifyDestination(update.spotify_upload)) return;
  const limit = update.schedule.max_articles_per_run;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    const field = document.getElementById('cfg-schedule-max_articles_per_run');
    setFieldError(field, 'Enter a whole number from 1 to 500.');
    field.focus();
    updateConfigActions('Check the article limit.', 'error');
    return;
  }
  if (configHasChanges('setup-') && !confirm('Saving configuration will discard unsaved changes in Setup. Continue?')) return;
  updateConfigActions('Saving…', 'busy');
  setEditorsBusy(true);
  try {
    const r = await apiFetch('/api/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(update),
    });
    if (r.ok) {
      if (currentConfig?.spotify_upload?.cli_path !== update.spotify_upload.cli_path) loadSpotifyStatus();
      if (await loadConfig()) updateConfigActions('Changes saved', 'saved');
      else updateConfigActions('Saved, but could not reload settings.', 'error');
      await loadOnboardingStatus();
    } else {
      const data = await r.json().catch(() => ({}));
      setEditorsBusy(false);
      const msg = showFieldErrors(data, cfgFieldId) || data.error || 'Failed to save';
      updateConfigActions(msg, 'error');
    }
  } catch (e) {
    updateConfigActions('Could not save. Try again.', 'error');
  } finally {
    setEditorsBusy(false);
  }
}

// ── Logout ──
async function doLogout() {
  if (configHasChanges('') && !confirm('Log out and discard unsaved settings?')) return;
  await fetch('/api/admin/logout', { method: 'POST' });
  savedFields.clear();
  window.location.href = '/admin';
}

// ── Init ──
initTabs();
initEpisodePlayer();
loadStatus();
loadEpisodes();
loadConfig().then(() => loadOnboardingStatus());
loadSpotifyStatus();
window.addEventListener('pagehide', cancelEpisodeDeletes);
window.addEventListener('beforeunload', event => {
  if (configHasChanges('')) event.preventDefault();
});
setInterval(loadStatus, 2000);
setInterval(loadEpisodes, 5000);
setInterval(() => { if (!document.hidden && currentConfig?.spotify_upload?.enabled) loadSpotifyCapacity(); }, 60000);
setInterval(loadOnboardingStatus, 30000);
setInterval(() => {
  const logsTab = document.getElementById('tab-logs');
  const autoRefresh = document.getElementById('logs-auto-refresh');
  if (
    logsTab &&
    logsTab.classList.contains('active') &&
    (!autoRefresh || autoRefresh.checked)
  ) {
    loadLogs();
  }
}, 5000);
