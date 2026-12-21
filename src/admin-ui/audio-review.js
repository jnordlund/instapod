// Keep the player and Undo button mounted across health polls. A replacement
// file gets a new review ID, even when its name and size stay the same.
const audioReview = document.getElementById('unreferencedAudio');
const audioFiles = document.getElementById('audioFiles');
const audioDeleteDialog = document.getElementById('audioDeleteDialog');
const audioRows = new Map();
let activePreview;

function clearAudioReview(message = '') {
  for (const row of audioRows.values()) row.dispose();
  audioRows.clear();
  audioFiles.textContent = message;
}

function closeAudioReview() {
  audioReview.open = false;
  clearAudioReview();
}

audioReview.addEventListener('toggle', () => {
  if (!audioReview.open) return clearAudioReview();
  clearAudioReview('Loading files…');
  loadHealth();
});
window.addEventListener('pagehide', closeAudioReview);

function audioReviewRow(file) {
  const url = '/api/unreferenced-audio/' + encodeURIComponent(file.reviewId);
  const row = historyElement('li');
  const info = historyElement('div', '', 'audio-info');
  const actions = historyElement('div', '', 'audio-actions');
  const message = historyElement('div', '', 'audio-message');
  message.setAttribute('role', 'status');
  info.append(historyElement('bdi', file.filename),
    historyElement('span', file.bytes.toLocaleString() + ' bytes · Modified ' + formatLogTimestamp(file.modifiedAt)), message);
  const preview = historyElement('button', 'Preview', 'btn btn-sm btn-ghost');
  const remove = historyElement('button', 'Delete', 'btn btn-sm btn-ghost audio-delete');
  for (const button of [preview, remove]) {
    button.type = 'button';
    button.dataset.audioReview = 'true';
  }
  actions.append(preview, remove);
  row.append(info, actions);

  let player;
  let timer;
  let deleting = false;
  let confirming = false;

  function stop() {
    if (!player) return;
    player.pause();
    player.removeAttribute('src');
    player.load();
    player.remove();
    player = undefined;
    activePreview = undefined;
    preview.textContent = 'Preview';
    preview.setAttribute('aria-expanded', 'false');
  }

  preview.setAttribute('aria-expanded', 'false');
  preview.addEventListener('click', () => {
    if (player) return stop();
    activePreview?.();
    episodeAudio.pause();
    message.textContent = '';
    player = document.createElement('audio');
    player.controls = true;
    player.setAttribute('aria-label', 'Preview ' + file.filename);
    player.addEventListener('error', event => {
      if (event.target !== player) return;
      stop();
      message.textContent = 'Cannot play this recording. Check the latest storage scan.';
    });
    player.src = url;
    row.append(player);
    activePreview = stop;
    preview.textContent = 'Stop';
    preview.setAttribute('aria-expanded', 'true');
    player.play().catch(error => {
      if (player && error.name === 'NotAllowedError') message.textContent = 'Press play to start the preview.';
    });
  });

  function cancel() {
    clearInterval(timer);
    timer = undefined;
    preview.hidden = false;
    remove.textContent = 'Delete';
    remove.classList.add('audio-delete');
    message.textContent = '';
  }

  async function commit() {
    clearInterval(timer);
    timer = undefined;
    if (!row.isConnected || !audioReview.open) return cancel();
    deleting = true;
    remove.disabled = true;
    remove.textContent = 'Deleting…';
    message.textContent = '';
    try {
      const response = await apiFetch(url, {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true }),
      });
      if (!response.ok) throw new Error((await response.json()).error || 'Could not delete the MP3.');
      showToast('MP3 deleted.');
    } catch (error) {
      deleting = false;
      cancel();
      if (error.message !== 'auth') showToast(error.message || 'Check the file list before retrying.', 'error', 7000);
    }
    await loadHealth();
  }

  remove.addEventListener('click', async () => {
    if (timer !== undefined) return cancel();
    if (confirming || deleting) return;
    stop();
    confirming = true;
    document.getElementById('audioDeleteName').textContent = file.filename;
    audioDeleteDialog.returnValue = '';
    audioDeleteDialog.showModal();
    await new Promise(resolve => audioDeleteDialog.addEventListener('close', resolve, { once: true }));
    confirming = false;
    if (audioDeleteDialog.returnValue !== 'delete' || !row.isConnected || remove.disabled) return;
    preview.hidden = true;
    remove.textContent = 'Undo';
    remove.classList.remove('audio-delete');
    remove.focus({ preventScroll: true });
    let seconds = 10;
    message.textContent = 'Deleting in 10 s';
    timer = setInterval(() => {
      if (--seconds === 0) return commit();
      message.textContent = 'Deleting in ' + seconds + ' s';
    }, 1000);
  });

  return {
    row,
    update(canPreview, canDelete) {
      if (!canPreview) stop();
      if (!canDelete && timer !== undefined) {
        cancel();
        message.textContent = 'Deletion canceled. Review the file again.';
      }
      preview.disabled = !canPreview || !file.bytes;
      remove.disabled = !canDelete || deleting;
    },
    dispose() {
      if (confirming) audioDeleteDialog.close('cancel');
      if (timer !== undefined) showToast('MP3 deletion canceled. Check the latest file list.', 'warning');
      clearInterval(timer);
      stop();
      row.remove();
    },
  };
}

function renderAudioReview({ disk, recoveryMode, jobs }) {
  audioReview.hidden = !disk?.unreferenced;
  if (audioReview.hidden) return closeAudioReview();
  document.getElementById('audioSummary').textContent = (recoveryMode ? 'MP3s to verify (' : 'Unreferenced MP3s (') + disk.unreferenced +
    (disk.truncated ? ' found, partial scan)' : ')');
  document.getElementById('audioRecovery').hidden = !recoveryMode;
  document.getElementById('audioGuidance').hidden = recoveryMode;
  if (!audioReview.open || !disk.unreferencedFiles) return;

  const canPreview = !recoveryMode && !disk.truncated;
  const blocker = document.getElementById('audioBlocker');
  blocker.textContent = recoveryMode ? '' : disk.truncated ? 'Wait for a complete scan to review these files.'
    : !disk.writable ? 'Check storage access before deleting files.'
    : jobs.running || jobs.queued ? 'Wait for active jobs to finish before deleting files.' : '';
  blocker.hidden = !blocker.textContent;
  const ids = new Set(disk.unreferencedFiles.map(file => file.reviewId));
  for (const [id, entry] of audioRows) {
    if (!ids.has(id)) {
      entry.dispose();
      audioRows.delete(id);
    }
  }
  if (!audioRows.size) audioFiles.replaceChildren();
  for (const file of disk.unreferencedFiles) {
    if (!audioRows.has(file.reviewId)) {
      const entry = audioReviewRow(file);
      audioRows.set(file.reviewId, entry);
      audioFiles.append(entry.row);
    }
    audioRows.get(file.reviewId).update(canPreview, canPreview && blocker.hidden);
  }
}
