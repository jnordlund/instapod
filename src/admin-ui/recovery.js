async function loadRecovery() {
  const panel = document.getElementById('recoveryPanel');
  const actions = document.getElementById('recoveryActions');
  const result = document.getElementById('recoveryResult');
  const heading = document.getElementById('recoveryHeading');
  actions.replaceChildren();
  result.replaceChildren();
  function action(text, task, danger = false) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-sm ' + (danger ? 'btn-danger' : 'btn-ghost');
    button.textContent = text;
    button.onclick = async () => {
      panel.querySelectorAll('select, button').forEach(node => { node.disabled = true; });
      result.textContent = 'Checking library…';
      try {
        await task();
      } catch (error) {
        result.textContent = error.message;
      } finally {
        panel.querySelectorAll('select, button').forEach(node => { node.disabled = false; });
      }
    };
    return button;
  }
  async function request(path, body) {
    const response = await apiFetch('/api/recovery' + path, body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Check failed. Refresh this page.');
    return data;
  }
  function commit(label, path, body, warning, danger) {
    return action(label, async () => {
      if (!confirm(warning)) {
        await loadRecovery();
        return;
      }
      result.textContent = 'Verifying files. Keep this page open…';
      await request(path, { ...body, confirm: true });
      window.location.reload();
    }, danger);
  }

  try {
    const { reason, backups, review } = await request('');
    panel.hidden = !reason && !backups.length;
    panel.open = !!reason;
    heading.textContent = {
      missing: 'Missing library index · Imports paused',
      unreadable: 'Unreadable library index · Imports paused',
      review: 'Restored library · Review before resuming',
      restoring: 'Interrupted recovery · Restart to attempt rollback',
    }[reason] || 'Library recovery';
    if (review) {
      const notice = document.createElement('p');
      notice.textContent = 'Restored ' + review.backup + '. Previous library in ' + review.rollback +
        '. Review your episodes and Spotify show first. An older backup may lack newer uploads. ' +
        review.held.length + ' additional bookmark IDs are held under Deleted episodes for local-only re-import.';
      actions.append(notice,
        commit('Verify and resume', '/resume', { id: review.id }, 'I reviewed the restored library and Spotify show. Resume scheduled imports? Unknown bookmarks may be narrated and uploaded again.'),
        commit('Roll back', '/rollback', { id: review.id }, 'Return to the library in use before this restore?', true));
      return;
    }
    if (reason === 'restoring') return;
    if (!backups.length) {
      result.textContent = 'Mount a verified backup in the backup directory or restore the original state.json with the server stopped.';
    } else {
      const select = document.createElement('select');
      select.setAttribute('aria-label', 'Backup to inspect');
      for (const backup of backups) select.add(new Option(backup, backup));
      select.onchange = () => result.replaceChildren();
      actions.append(select, action('Preview restore', async () => {
        const id = select.value;
        const data = await request('/preview', { id });
        const mb = bytes => Math.ceil(bytes / 1048576) + ' MiB';
        result.textContent = [
          'Verified backup from ' + new Date(data.createdAt).toLocaleString(),
          'Episodes now: ' + (data.currentEpisodes ?? 'unknown') + ' · After restore: ' + data.episodes,
          'Missing or empty local audio: ' + (data.missing.join(', ') || 'none'),
          'Unreferenced local audio: ' + (data.unreferenced.join(', ') || 'none'),
          'IDs held back from automatic import: ' + (data.held.join(', ') || 'none'),
          'Backup also contains: ' + ([data.hasConfig && 'configuration', data.hasSpotify && 'managed Spotify settings'].filter(Boolean).join(', ') || 'no settings'),
          'Required: ' + mb(data.required) + ' · Available: ' + mb(data.available),
          data.fits ? 'Current files will be retained for rollback. Imports stay paused until you review the result.' : 'Free more space before restoring.',
        ].join('\n');
        if (data.fits) result.append(commit('Restore library', '/restore', { id, receipt: data.receipt },
          'Replace the current library and audio with the verified backup? Current files will be retained for rollback.', true));
      }));
    }
    actions.append(action('Refresh backups', loadRecovery));
  } catch (error) {
    panel.hidden = false;
    panel.open = true;
    result.textContent = error.message;
  }
}
loadRecovery();
