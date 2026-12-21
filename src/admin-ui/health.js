// Display only server-calculated health. No service checks or configuration requests here.
function healthBytes(bytes) {
  if (bytes == null) return 'Unknown';
  if (bytes < 1024) return bytes + ' B';
  const unit = Math.min(4, Math.floor(Math.log(bytes) / Math.log(1024)));
  return (bytes / (1024 ** unit)).toFixed(1) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit];
}

function healthMetrics(id, metrics) {
  document.getElementById(id).replaceChildren(...metrics.map(([label, value]) => {
    const field = historyElement('div');
    field.append(historyElement('dt', label), historyElement('dd', value));
    return field;
  }));
}

const audioReview = document.getElementById('unreferencedAudio');
const audioFiles = document.getElementById('audioFiles');
let audioUpdatedAt;
audioReview.addEventListener('toggle', () => {
  audioUpdatedAt = undefined;
  if (audioReview.open) {
    audioFiles.textContent = 'Loading files…';
    loadHealth();
  } else {
    audioFiles.replaceChildren();
  }
});

function renderAudioReview({ disk, recoveryMode, refreshedAt }) {
  audioReview.hidden = !disk?.unreferenced;
  if (audioReview.hidden) {
    audioReview.open = false;
    return;
  }
  document.getElementById('audioSummary').textContent = (recoveryMode ? 'MP3s to verify (' : 'Unreferenced MP3s (') + disk.unreferenced +
    (disk.truncated ? ' found, partial scan)' : ')');
  document.getElementById('audioRecovery').hidden = !recoveryMode;
  document.getElementById('audioGuidance').hidden = recoveryMode;
  if (!audioReview.open || !disk.unreferencedFiles || audioUpdatedAt === refreshedAt) return;
  const rows = disk.unreferencedFiles.map(file => {
    const row = historyElement('li');
    row.append(historyElement('bdi', file.filename),
      historyElement('span', file.bytes.toLocaleString() + ' bytes · Modified ' + formatLogTimestamp(file.modifiedAt)));
    return row;
  });
  audioFiles.replaceChildren(...rows);
  audioUpdatedAt = refreshedAt;
}

function reviewSpotifyErrors() {
  switchTab('episodes');
  episodeSearch.value = '';
  episodeSpotifyFilter.value = 'errors';
  applyEpisodeFilters();
  episodeSpotifyFilter.focus();
  loadEpisodes();
}

function showSpotifyConnection() {
  switchTab('config');
  document.getElementById('spotifyHeading').focus();
}

function renderHealth(data) {
  const { imports, scheduler, diagnostics: d } = data;
  const time = value => value ? formatLogTimestamp(value) : 'Never';
  const badge = document.getElementById('statusBadge');
  badge.textContent = { ok: '● Healthy', degraded: '● Degraded', unhealthy: '● Unhealthy' }[data.status];
  badge.className = 'badge ' + { ok: 'ok', degraded: 'warning', unhealthy: 'danger' }[data.status];
  document.getElementById('healthUpdated').textContent = d.refreshedAt ? 'Updated ' + time(d.refreshedAt) : 'Checking…';
  healthMetrics('healthTimes', [
    ['Last automatic Instapaper check', time(imports.lastSuccessfulCheck)],
    ['Last episode created', time(imports.lastEpisodeCreated)],
    ['Next scheduled run', scheduler.enabled ? time(scheduler.nextRun) : 'Disabled'],
  ]);
  const outcome = {
    created: 'Episodes created', empty: 'No new articles', held: 'All candidates waiting or paused',
    partial: 'Partially completed', failed: 'Import failed', blocked: 'Import blocked',
  }[d.lastAutomaticOutcome] || 'No result yet';
  const failures = imports.consecutiveFailures;
  document.getElementById('healthOutcome').textContent = 'Last automatic run · ' + outcome +
    ' · ' + failures + (failures === 1 ? ' failed run' : ' consecutive failures') +
    ' · ' + imports.waiting + ' waiting · ' + imports.paused + ' paused';

  const warnings = [];
  function warn(text, target, label) {
    const row = historyElement('li', text + ' ');
    if (target) {
      const button = historyElement('button', label, 'health-link');
      button.type = 'button';
      button.dataset.navigation = 'true';
      button.addEventListener('click', typeof target === 'function' ? target : () => switchTab(target));
      row.append(button);
    }
    warnings.push(row);
  }
  if (d.recoveryMode) warn('Imports are paused. Open Library recovery above to review your library and backups.', 'logs', 'Review logs');
  if (d.configurationProblems.length) warn('Check settings for ' + d.configurationProblems.join(', ') + '.', 'config', 'Open configuration');
  if (d.missed) warn('A scheduled run was missed. Check for a long-running job or review the schedule.', 'config', 'Check schedule');
  if (d.lastAutomaticOutcome === 'blocked' && !d.recoveryMode) warn('Automatic import could not start or finish. Check access and storage.', 'logs', 'Review logs');
  if (d.backup.status === 'error') warn('Backup failed. Check destination space and permissions before retrying.', 'logs', 'Review logs');
  if (d.lowDisk || (data.storage.status === 'unhealthy' && !d.recoveryMode)) warn('Check available space and write access to the data and audio directories.', 'logs', 'Review logs');
  const disk = d.disk;
  renderAudioReview(d);
  if (disk?.missing || disk?.empty) {
    warn('Audio files: ' + (disk.missing ?? 'unknown') + ' missing, ' + disk.empty + ' empty. Check your backup.', 'episodes', 'Review episodes');
  }
  if (disk?.truncated) warn('Storage check reached its limit. The file list, counts and size are partial. Missing files could not be counted.');
  if (d.spotifyErrors) warn(d.spotifyErrors + (d.spotifyErrors === 1 ? ' episode has' : ' episodes have') +
    ' a saved Spotify error.', reviewSpotifyErrors, 'Review episodes');

  const names = { instapaper: 'Instapaper', openai: 'OpenAI translation', tts: 'Text to speech', spotify: 'Spotify' };
  const metrics = d.providers.map(provider => {
    const name = names[provider.name];
    if (provider.status === 'error') {
      if (provider.name === 'spotify') warn('The last Spotify service call failed.', showSpotifyConnection, 'Check Spotify connection');
      else warn(name + ' failed. Check credentials and service availability.', 'config', 'Check configuration');
    }
    const status = { disabled: 'Disabled', unknown: 'No calls observed', error: 'Error', ok: 'OK' }[provider.status];
    return provider.lastSuccess ? [name + ' · ' + status, 'Last success ' + time(provider.lastSuccess)] : [name, status];
  });
  const list = document.getElementById('healthWarnings');
  // Keep the focused action in place while polling.
  if (list.textContent !== warnings.map(node => node.textContent).join('')) list.replaceChildren(...warnings);

  healthMetrics('healthDetails', [
    ...metrics,
    ['Available storage', healthBytes(disk?.freeBytes)],
    ['Library audio', healthBytes(disk?.libraryBytes)],
    ['MP3 files', disk ? (disk.missing ?? 'Unknown') + ' missing · ' + disk.empty + ' empty · ' + disk.unreferenced + ' unreferenced' : 'Unavailable'],
    ['Last successful backup', d.backup.lastSuccess ? time(d.backup.lastSuccess) : 'No backup recorded'],
    ['Recovery mode', d.recoveryMode ? 'Required' : 'Off'],
    ['Jobs', d.jobs.running + ' running · ' + d.jobs.queued + ' queued'],
    ['Server process', (d.process.cpuPercent == null ? 'CPU pending' : d.process.cpuPercent + '% CPU') + ' · ' + healthBytes(d.process.memoryBytes) + ' RSS'],
    ['Instapod ' + data.version, 'Uptime ' + Math.floor(data.uptimeSeconds / 3600) + 'h ' + Math.floor(data.uptimeSeconds / 60) % 60 + 'm'],
  ]);
}

let healthVersion = 0;
async function loadHealth() {
  const version = ++healthVersion;
  try {
    const includeAudio = audioReview.open && document.getElementById('tab-imports').classList.contains('active');
    const response = await apiFetch(includeAudio ? '/api/health?include=audio' : '/api/health');
    if (!response.ok) throw new Error('Health unavailable');
    const data = await response.json();
    if (version === healthVersion) renderHealth(data);
  } catch (error) {
    if (version !== healthVersion || error.message === 'auth') return;
    audioUpdatedAt = undefined;
    if (audioReview.open) audioFiles.textContent = 'Could not refresh files. Retrying…';
    const badge = document.getElementById('statusBadge');
    badge.textContent = 'Health unknown';
    badge.className = 'badge warning';
    document.getElementById('healthUpdated').textContent = 'Could not refresh health. Retrying…';
  }
}

loadHealth();
setInterval(() => { if (!document.hidden) loadHealth(); }, 10000);
