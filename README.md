# 🎙️ Instapod

Convert your [Instapaper](https://www.instapaper.com/) articles into a personal podcast feed — automatically fetched, translated, read aloud via text-to-speech, and optionally uploaded to Spotify.

## Screenshots

All screenshots use fictional data.

### Admin dashboard

![Episodes tab with one of six episodes playing and 24 Spotify slots available](assets/screenshots/admin-episodes.png)

<details>
<summary>Landing page</summary>

![Instapod landing page with the Open admin button](assets/screenshots/landing.png)

</details>

## How it works

```
Instapaper → Fetch articles → Translate (LLM) → Text-to-Speech → RSS Feed
                                                              ↘ Spotify Upload
```

1. **Fetch** — Pulls saved articles from Instapaper, filtered by tag
2. **Translate** — Translates article text via any OpenAI-compatible API
3. **Synthesize** — Reads the article aloud using Edge TTS or an [OpenAI-compatible TTS provider](TTS.md)
4. **Serve** — Hosts an RSS podcast feed you can subscribe to in any podcast app
5. **Upload** — Optionally saves new episodes to Spotify via `save-to-spotify`

## Quick start

### 1. Create a config file

```bash
mkdir -p data
touch config.yaml
chmod 600 config.yaml
```

Instapod can start with an empty config file. The admin UI will guide you through the required setup.

If you prefer editing YAML by hand, copy [`config.example.yaml`](config.example.yaml) to `config.yaml` and fill in all required values before starting.

### 2. Run with Docker (recommended)

The container runs as an unprivileged user (UID and GID 1000 by default). Both `./data` and `./config.yaml` must be writable. On Linux, if your files belong to another non-root user, set `INSTAPOD_UID` and `INSTAPOD_GID` in your Compose `.env` to that owner’s numeric IDs. Run `id -u` and `id -g` to check your own IDs. For an existing installation, [review the upgrade steps](#upgrading-an-existing-installation) first.

```bash
docker compose up --build -d
```

Keep the server on a trusted network during first setup. Open `http://localhost:8080/admin`, set an admin password, and complete the **Setup** tab.

The feed is available at `http://localhost:8080/feed` once setup is complete and the pipeline has run. If feed access protection is enabled, use the tokenized URL shown in the admin UI instead.

### 3. Run locally

```bash
npm ci
DATA_DIR=./data npm run dev
```

Open `http://localhost:8080/admin`, set an admin password, and complete the **Setup** tab.

### 4. First-run setup

Setup opens the first incomplete section. Save progress at any time to move to the next missing field. Before you finish, check which articles will be imported and the limit per run. You can change these under **Configuration → Filters** and **Configuration → Schedule**.

1. **Instapaper** — username, password, consumer key, and consumer secret
2. **Translation** — OpenAI-compatible API base, API key, model, and target language
3. **Feed** — public base URL and podcast metadata
4. **First run** — create the first local episode. A successful check with no new articles leaves this step open.

Scheduled imports and **Run Now** stay disabled until the core configuration is runnable. Optional settings like TTS tuning, schedule, access control, translation prompts, and Spotify upload remain available in **Configuration**.

### 5. Optional: enable Spotify upload

Open `http://localhost:8080/admin`, go to **Configuration → Spotify Upload**, then:

1. Click **Install CLI** if needed. You can check the CLI path under **Advanced settings**.
2. Click **Authenticate** and open the Spotify authorization link
3. Paste the redirect URL back into the admin UI and complete auth
4. Enable **Upload new episodes to Spotify** and save the configuration

Newly processed episodes will then be uploaded with Spotify's `save-to-spotify` CLI.

## Library and imports

In **Episodes**, search by title or source. Open **Sort & filter** to narrow by Spotify status or sort by publication date or duration. If there are no Spotify statuses and uploads are off, the button reads **Sort**. **Reset** keeps your search and restores the default order and Spotify filter. Select a linked source to open the original article. Instapod saves HTTP and HTTPS links for new episodes. Older episodes without a saved URL still show the source name.

Use **Change narration voice** to rebuild a single episode using the current TTS provider and a different voice. This fetches the article from Instapaper again and may incur translation and narration charges. The saved title, publication date, default voice and Spotify copy stay unchanged. Instapod switches to the new MP3 only after generation succeeds. The previous audio remains playable if a step fails.

**Imports** shows the latest result below any active blockers, followed by system health and earlier imports. The 25 most recent runs are retained. Created episodes count local audio, even when a Spotify upload needs attention. The last successful import time advances on a completed run, including a check with no new articles. A failed or partial run leaves that time unchanged. Empty article bodies and blank translations stop before narration. If the translation provider reports a length limit, Instapod splits the affected segment up to three times before reporting a failure.

- **Retry failed articles** fetches outstanding failures from that run, up to the current article limit. It skips articles that have since succeeded or been deleted. For a failed bookmark list request, use **Run Now**.
- **Episodes** handles Spotify failures and capacity approvals separately so you can reuse the saved MP3.
- **Imports → Deleted episodes → Re-import** recreates a local episode from its Instapaper bookmark. It can incur processing charges and leaves Spotify unchanged. The bookmark must still be readable. Failed re-imports stay in the deleted list for another attempt.

After confirming deletion of an episode or an unreferenced MP3, you have ten seconds to select **Undo**. Switching admin tabs during the countdown cancels deletion. Episode deletion removes the local MP3 and RSS entry and leaves Spotify unchanged. Instapod keeps the bookmark ID and metadata in `state.json` so automatic imports skip it. The history and deletion records begin with this version. Backups can contain private article links and titles.

### Limit import costs

Set **Configuration → Schedule → Maximum articles per run** to a whole number from 1 to 500. The default is **10**, including on existing installations without this setting. The equivalent YAML setting is `schedule.max_articles_per_run`.

Instapod counts unique, eligible articles before fetching their text. An attempt counts toward the limit even if it fails. **Imports** shows how many articles were deferred by the limit. They remain eligible on later runs while they match your Instapaper filters. A long article can require several provider requests, so the limit cannot guarantee a particular bill.

| Consecutive failures for one article | Next automatic attempt |
|---|---|
| 1 | First eligible import at least 1 hour later |
| 2 | First eligible import at least 6 hours later |
| 3 or more | Paused until you retry the article manually |

Startup imports, scheduled imports and **Run Now** all respect these delays. The timer starts when the article fails. It does not schedule an extra run. Waiting and paused articles take no slots. Other articles can still be imported.

After fixing the problem, open **Imports → Waiting and paused articles** and select **Retry now** for one article, or use **Retry failed articles** on a recent run. Both actions override the delay or pause and can incur charges. A failed manual attempt counts as another failure. Saving the local episode clears the failure record, even if Spotify needs attention. Failure records survive restarts and remain available after the original run leaves the history.

Instapod fetches article text again on retry. It reuses completed translations when the article and translation settings still match. If only the title translated successfully, Instapod can reuse that title. Private cache files in `data_dir/translation-cache/` can contain translated text. Keep the directory and backups private. Instapod removes the entry after saving the episode, ignores entries after seven days and cleans up expired files on the next import. If private storage is unavailable, the import can continue and a retry may require another translation.

### Shared provider interruptions

**Imports → Paused services** shows the affected service, reason, deferred count for the last affected batch and the next eligible check. An Instapaper list failure can occur before a count is available. Article-specific failures such as unreadable text keep their own retry schedules.

- Invalid credentials, denied access and exhausted quota pause the affected service across restarts. Choose **Open settings** to review the matching section without losing unsaved changes. Correct the settings or billing problem, save changes, then choose **Back to Imports** and **Check service**. The check uses the saved settings and may incur a small translation or narration charge. It never uploads an episode.
- Rate limits and temporary outages respect `Retry-After` when available and otherwise wait five minutes. A later import can try the service again after that time. Explicit checks respect the same deadline.
- A shared error stops further requests to that service in the run. Work already in flight can finish. Cached translations and articles that bypass translation can still proceed when translation is paused. The selected TTS provider and API mode stay unchanged.
- After a successful check, use **Run Now** or wait for the schedule. The normal article limit, existing retry counts and deliberate pauses still apply. Use **Re-import** separately for a deleted episode. Spotify has its own approval and retry controls.

## Monitoring Instapod

Open **Admin → Imports → System health** or click the status badge at the top of admin. The panel shows the most recent automatic check, when an episode was last saved, and the next scheduled run. Expand **Services, storage and jobs** for details. The panel shows local times. API timestamps use UTC, with `null` for unknown times.

| Endpoint | How to use it |
|---|---|
| `GET /healthz` | Use this public probe for container restarts. A responsive process returns HTTP 200 and `{"status":"ok"}`, even during a provider outage. |
| `GET /health` | Use this public JSON summary for alerts. It continues to return HTTP 200 while the server responds. It includes version, uptime, episode count, last run, automatic import activity, scheduler state and storage status. |
| `GET /api/health` | Sign in to admin from an allowed IP address to see the same summary and a private `diagnostics` object. Health requests use cached measurements and never call providers, start imports or scan files. |

**Upgrading a monitor** — Clients that used to expect a constant `status: "ok"` at `/health` should use `/healthz` for liveness. For example, in Uptime Kuma, use an HTTP monitor for `/healthz` and a separate JSON query monitor for `/health`. Read the top-level `status` and expect the string `ok`. An HTTP status check alone will miss operational problems.

The most severe active condition determines the summary.

| Status | Meaning |
|---|---|
| `ok` | No active warnings. A successful check that finds no new articles is healthy, regardless of the age of the latest episode. An unused integration has no observed result yet. |
| `degraded` | Check Imports for missed runs, outstanding article or Spotify failures, waiting or paused articles, service errors, a failed backup, low space, MP3 discrepancies or an incomplete scan. |
| `unhealthy` | Setup or storage is blocking work, the library needs recovery, the last automatic run was interrupted or could not prepare the import, or every attempted article failed and failures remain. |

### Reading the timestamps and counters

- `imports.lastSuccessfulCheck` advances when a startup or scheduled import has read every configured Instapaper list. Article processing may still fail. Run Now, retries and re-imports leave this timestamp unchanged.
- `imports.lastEpisodeCreated` records a successful local save, including re-import. Changing a voice or editing a title leaves it unchanged. Older libraries use the latest available publication date until a new episode is saved. Instapod never infers an automatic check from a legacy `lastRun`.
- `lastRun` is the latest fully completed run of any kind, including empty checks and successful retries. When every candidate is waiting or paused, the run is partial and leaves this time unchanged. `episodeCount` counts current library entries.
- `imports.consecutiveFailures` counts failed or partial automatic runs since the last completed automatic run. Checks that only encounter waiting or paused articles leave the streak unchanged. Manual interventions can resolve an active warning without changing the historical streak. Waiting includes articles eligible for their next retry. Paused articles require an explicit retry. The history survives restarts and the 25-run display limit.
- A run is missed if cron reports a missed tick, another job occupies the queue at the scheduled time, or the expected start is over 60 seconds late. The next accepted tick clears the warning. Stopping the scheduler clears its live timing state and returns `enabled: false` and `nextRun: null`. A disabled schedule alone raises no alert.

### Review warnings in System health

- **Unreferenced MP3s** lists recordings with no matching library entry. A partial scan may omit files. In **Imports → System health**, expand the list and choose **Preview** to listen, seek or stop. Compare the filename and byte count with an earlier backup’s `manifest.json`. **Keep a separate copy of anything you need. New library backups skip these files.**
- To remove one recording, choose **Delete**, check the filename and confirm **Delete MP3**. Choose **Undo** within ten seconds to keep it. Closing the list or leaving Imports during the countdown also cancels deletion. After the countdown the browser requests permanent deletion. There is no automatic cleanup.
- Instapod rechecks the recording and library before deleting. It refuses changed, replaced, linked or newly referenced files. Wait for a complete storage check, writable storage, recovery to finish and all jobs to stop. Removing an unreferenced MP3 leaves the library, RSS feed, existing backups and Spotify unchanged.
- **Review episodes** on a Spotify warning opens **Episodes → Open errors**. Expand a status to see the saved error and whether Instapod has a remote ID. With an ID, **Retry status check** only checks the existing upload. Without an ID, check the show for duplicates before confirming **Retry upload**. Any required replacement approval still applies.
- **Mark as handled** records the review time and retains the error under **Episodes → Handled**. This removes that occurrence from monitoring without contacting Spotify. A later failure alerts again, even with identical text. A rejected stale review means the episode changed. Check its current status before trying again.
- **Check Spotify connection** opens **Configuration → Spotify Upload**. To check now, open **More Spotify options** and choose **Refresh status**, or use the refresh arrow beside **Spotify episodes**. With Spotify uploads enabled, the visible admin page also checks capacity every minute.
- When Spotify returns the show's episode list, even an empty one, Instapod clears the earlier service warning and saves the time of recovery. Checking local sign-in alone cannot clear it. A successful upload or episode status retry can also clear the warning. Open episode errors and other warnings still affect overall health. The badge updates on the next health poll, normally within ten seconds.

### Interpreting diagnostics

Provider observations come from imports, successful service checks, narration changes and Spotify upload or status retries. Translation means the configured OpenAI-compatible translation service. TTS covers the selected narration provider. Cached or skipped translations do not count as calls. A new success clears the service error. A failed operation retains the previous success time. Check Configuration and the affected articles or episodes before retrying.

At startup, every minute and after imports or episode deletions, Instapod checks storage in the background. The admin panel polls cached results every 10 seconds. CPU is the server process's average usage over the sampling interval (100% equals one core). Memory is its resident size. Jobs count queued and running work in the server queue.

The storage check reads at most 4,096 directory entries and stops starting file checks after five seconds. It counts missing references, zero-byte files and unreferenced MP3s without modifying them. Library size counts referenced audio once per filename. A truncated check reports partial totals and an unknown missing count. Below 256 MiB free, check available space. If storage is unavailable or unwritable, check the volume mount and permissions.

An unreadable index or a missing index with surviving MP3s triggers a recovery warning and pauses imports. Preserve the files and restore a verified matching index before resuming. Backup status is unknown until a backup producer records an outcome in `state.json` under `health.backup` (`lastSuccess` in UTC and `failed` as a boolean). The offline backup command verifies the copy and leaves the live index unchanged. Automatic backups are not included. Check the destination and permissions after a backup failure.

## Library recovery

If an existing library loses `state.json` or the index becomes unreadable, admin shows **Library recovery**. Imports, episode changes and Spotify writes pause. Individually readable episodes remain available. During recovery, `/health` reports `unhealthy`, `/api/health` shows `diagnostics.recoveryMode` and `/healthz` remains available. An empty first installation without previous audio, a backup manifest or an initialization marker starts normally. On a replacement host, mount your backups **before the first start** so that imports stay paused even with an empty data directory.

### Create a verified backup while stopped

Finish active jobs and stop the service before running the offline writer. On a local build use the same configuration path and data directory as the server.

```sh
npm run build
CONFIG_PATH=./config.yaml DATA_DIR=./data node dist/create-backup.js
```

With Docker Compose and an existing image built from this version, use the mounted data and config.

```sh
docker compose stop instapod
docker compose run --rm --no-deps instapod node dist/create-backup.js
docker compose start instapod
```

A successful command prints a backup ID. A version 1 backup is a private directory containing `manifest.json`, `state.json`, referenced MP3s under `audio/`, and, when present, the persisted `config.yaml` and files under the managed `config/` directory. The manifest records a version, creation time, relative paths, byte lengths and SHA-256 checksums. The writer checks the copy before publishing it. This is a manual snapshot with no automatic rotation. Check available storage and keep a second copy on another disk.

The default location is `data_dir/backups/<id>/`. To use a separate volume, mount it outside the audio directory and set `INSTAPOD_BACKUP_DIR` to its path in both the writer and server environments. Use only trusted backups. Checksums detect damaged files but cannot establish who created a backup. Keep credentials and backups private. Environment variables and an external `XDG_CONFIG_HOME` must be backed up separately.

### Preview, restore and resume

1. Open **Library recovery** in authenticated admin. If necessary, mount the complete backup directory and refresh. The panel appears when backups exist or recovery is needed. Select the ID and choose **Preview restore**. Review the episode count, missing and unreferenced local audio, held IDs and free space. Staging needs room for another copy of the library.
2. Confirm **Restore library** while no jobs are active. Instapod verifies the snapshot again, stages it locally and moves the previous index and audio into `.restore-<id>/previous/` under the data directory. This includes unreferenced files. Keep the data directory on one filesystem with a single running server. A separately mounted backup directory is supported.
3. The restore changes the library and audio only. Current login, configuration and credentials remain active. To recover settings on a replacement host, stop the server, inspect and copy the backed-up configuration and managed Spotify files to their original locations, supply the environment overrides and restart. Reauthenticate Spotify if needed. Leave the recovery journal in place.
4. Check playback, titles and the Spotify show. An older snapshot may lack more recent uploads. Known additional IDs from the previous index or identifiable audio filenames are held in **Imports → Deleted episodes** for explicit local-only re-import after resuming. If the old index is lost, some filenames have no recoverable ID. Reconcile newer work in Instapaper before resuming to avoid duplicate narration or uploads.
5. Choose **Verify and resume** to recheck the restored files and enable scheduled work, or **Roll back** to reinstate the previous library. No restart is required for a library-only restore. A restart during a file swap attempts rollback. A restart after the swap preserves the review hold. If rollback cannot finish, writes stay blocked. Preserve the journal and both copies, check disk permissions and retry startup.

If no verified backup exists, stop the server and recover the matching index and audio from a trusted external copy. Never create an empty replacement index for an existing library. Test recovery in a separate empty data directory before relying on a backup. The offline drills are in [recovery.test.ts](tests/recovery.test.ts).

## Upgrading an existing installation

1. Stop Instapod after any active import or Spotify upload completes. Back up `config.yaml` and `data/`, including MP3s and Spotify credentials. Keep backups private.
2. Check write access for the container user. Files from an older root-run container may need their ownership adjusted, including existing audio, state, Spotify CLI and token directories.
3. If you run a reverse proxy, configure [trusted proxies](#admin-access-and-reverse-proxies) before restarting. Then rebuild with `docker compose up --build -d`.
4. Sign in with your existing password. On first startup the server replaces legacy `admin.password` with a salted scrypt `admin.password_hash` and generates a new `admin.session_secret`. This rewrite also reformats YAML and removes comments. Existing sessions expire. Subsequent password changes sign out other devices.
5. Check the episode list and feed. Instapod continues using `state.json`. Keep one server and its import worker on a local filesystem in the same PID namespace. Separate containers sharing the same library are unsupported.

## Admin access and reverse proxies

By default, the server uses the direct peer address for admin access and login rate limits. Behind a reverse proxy, that address may be the proxy itself. Set `server.trusted_proxies` in YAML to the exact proxy addresses or narrow CIDR ranges, then restart. The proxy must overwrite the forwarded client and protocol headers. For example, with a proxy at `192.0.2.10` and admins on `192.168.10.0/24`, use the following settings.

```yaml
server:
  trusted_proxies: ["192.0.2.10"]
admin:
  allowed_cidrs: ["192.168.10.0/24"]
```

Restrict direct access to the application port when using a proxy. Serve admin traffic over HTTPS and forward `X-Forwarded-Proto: https` so Instapod sets the Secure cookie flag. See [Express behind proxies](https://expressjs.com/en/guide/behind-proxies/). An empty `admin.allowed_cidrs` list disables IP filtering.

Environment variables override YAML settings. Saving the form preserves the underlying file values for overridden fields, including API keys and feed tokens. To change an override, update the environment and restart. Review old config files and backups for secrets saved by earlier versions. Other service credentials entered in the form are still stored in YAML.

## Using with Instapaper

Instapod uses **tags** to decide which articles to convert. The workflow:

1. Save an article to Instapaper (via browser extension, app, or email)
2. Tag the article with your configured tag (e.g. `pod`)
3. Instapod picks it up on the next scheduled run, translates it, and generates an audio episode

Configure which tags to watch in `config.yaml`:

```yaml
filters:
  tags: ["pod"]  # Articles tagged "pod" become episodes
```

- Use **one or more tags** — articles matching any tag are included
- Set `tags: []` to process **all** saved articles (not recommended for large libraries)
- Articles are only processed once; re-tagging a processed article won't regenerate it

> **Tip:** Create a dedicated tag like `podd` or `listen` so you can selectively choose which articles become podcast episodes.

## Subscribing with a podcast app

Once the feed is accessible, add it to your podcast app as a custom RSS feed:

| App | How to add |
|---|---|
| **Apple Podcasts** | Library → ⋯ → Follow a Show by URL → paste feed URL |
| **Overcast** | Add Podcast → Add URL → paste feed URL |
| **Pocket Casts** | Search → "Submit RSS" → paste feed URL |
| **Spotify** | Supported via `save-to-spotify` upload; enable Spotify Upload in Admin |
| **AntennaPod** | + Add Podcast → RSS feed URL → paste feed URL |

Your feed URL is: `https://<your-domain>/feed`

If feed access protection is enabled in **Configuration → Server & Feed**, the URL becomes:

```text
https://<your-domain>/<token>/feed
```

Audio enclosures use the same tokenized prefix. Each new enclosure points to `/audio/episodes/<bookmarkId>.mp3` under that prefix. Changing the narration voice preserves the episode GUID, publication date and enclosure URL. Filename links that still worked at upgrade continue to resolve to the current MP3 after voice changes. Deleting the episode stops both links. An app that already downloaded an older recording may need to remove its local copy and download the episode again. Links already broken before upgrading cannot be reconstructed from a missing filename.

New episodes appear automatically as Instapod processes tagged articles. Each RSS enclosure lists its MP3 size in bytes. Episodes with missing or empty audio stay in the library and are omitted from RSS until the file is restored. The server generates RSS on request. Older `feed.xml` files are no longer updated and may contain private feed URLs.

## Configuration

See [`config.example.yaml`](config.example.yaml) for all options:

Instapod validates configuration in two modes:

- **Draft** — used by the admin UI so first-run setup can be saved gradually
- **Runnable** — required before scheduled imports, manual pipeline runs, and startup imports are allowed

| Section | Key | Description |
|---|---|---|
| `instapaper` | `consumer_key`, `consumer_secret`, `username`, `password` | Instapaper API credentials |
| `filters` | `tags` | Only process articles with these tags (empty = all) |
| `translation` | `api_base`, `api_key`, `model` | OpenAI-compatible translation API |
| `translation` | `target_language`, `skip_if_same`, `title_prompt`, `text_prompt` | Target language, language-skip, and translation prompt templates |
| `tts` | `provider`, `voice`, `rate`, `pitch` | TTS provider and Edge narration voice settings |
| `tts.openai` | `api_mode`, `api_base`, `api_key`, `model`, `voice`, `instructions`, `speed` | [OpenAI-compatible narration](TTS.md) |
| `spotify_upload` | `enabled`, `cli_path`, `show_id`, `new_show`, `language`, `summary`, `image_path`, `wait_for_ready`, `episode_limit`, `auto_delete_oldest` | Optional upload to Spotify via `save-to-spotify` |
| `schedule` | `cron` | How often to check for new articles |
| `schedule` | `max_articles_per_run` | Maximum article attempts per run, including retries (1–500, default 10) |
| `server` | `port`, `base_url`, `trusted_proxies` | HTTP port, public URL and proxy addresses |
| `admin` | `allowed_cidrs` | Networks allowed to access admin pages and APIs |
| `feed_access` | `enabled`, `token` | Optional tokenized feed/audio URLs |
| `feed` | `title`, `description`, `language`, `author`, `image` | Podcast feed metadata |
| `data_dir` | — | Where audio files and state are stored |

### Narration and language

Edge TTS is the default. Select **Configuration → Text-to-Speech** to choose a TTS provider and narration voice. With the OpenAI-compatible provider, select the TTS API mode explicitly. **Audio Chat Completions** (`audio-chat`) and **Speech API** (`speech`) return MP3 audio. **Realtime** (`realtime`) uses a WebSocket and requires FFmpeg on the server. Docker includes it. Instapod keeps TTS and translation credentials separate and uses only the selected mode. See the [TTS guide](TTS.md) for model selection, previews and environment variables.

Spoken introductions follow `translation.target_language` for translated articles. RSS descriptions and introductions for untranslated articles use `feed.language`. Spotify uses `spotify_upload.language` unless you provide a custom summary template. Swedish and English include a short phrase before the source. Other languages use the source name alone.

#### Edge TTS voices

Any [Microsoft Edge TTS voice](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/language-support) works. Some Swedish examples:

- `sv-SE-SofieNeural` (female)
- `sv-SE-MattiasNeural` (male)

### Translation API

Instapod translates articles using any **OpenAI-compatible** chat completions API (`/v1/chat/completions`). This means you can use:

| Provider | `api_base` | Notes |
|---|---|---|
| **OpenAI** | `https://api.openai.com/v1` | Official API, requires API key |
| **Azure OpenAI** | `https://<resource>.openai.azure.com/openai/deployments/<model>/v1` | Enterprise |
| **Ollama** | `http://localhost:11434/v1` | Free, local, runs on your hardware |
| **LM Studio** | `http://localhost:1234/v1` | Local with GUI |
| **Any proxy** | Varies | Anything that speaks the OpenAI protocol |

```yaml
translation:
  api_base: "http://localhost:11434/v1"  # Point to your API
  api_key: "sk-..."                       # API key (or dummy for local)
  model: "gpt-4o-mini"                    # Model name as the API expects it
  target_language: "svenska"
  skip_if_same: true                      # Skip translation if already in target language
  title_prompt: "You are a translator. Translate the following title to {{target_language}}. Return only the translated title, nothing else."
  text_prompt: "You are a translator. Translate the following text to {{target_language}}. Preserve paragraph breaks. Return only the translated text, nothing else."
```

`{{target_language}}` is replaced with the current `target_language` value before sending prompts to the API.

> **Self-hosting tip:** If you want to proxy your existing ChatGPT, Claude, or Gemini subscriptions as an OpenAI-compatible API, check out [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI). It wraps multiple AI providers behind a single `/v1/chat/completions` endpoint with OAuth support and load balancing.

### Spotify upload

Instapod supports Spotify by uploading generated MP3 episodes through Spotify's [`save-to-spotify`](https://github.com/spotify/save-to-spotify) CLI. This is separate from the RSS feed path because Spotify does not support subscribing to arbitrary private RSS feeds in the same way podcast apps do.

Short setup:

1. Open `/admin`
2. Use **Install CLI** if `save-to-spotify` is not already detected
3. Use **Authenticate** and complete the browser login flow
4. Enable **Upload new episodes to Spotify**
5. Choose an **Upload destination** and save changes. **Most recent show** uses the latest show or creates one if needed. **Specific show** keeps episodes together using a show ID or URI. **New show per upload** creates a separate show for every episode, even when titles match.

![Spotify Upload settings with a 30-episode limit and automatic deletion turned off](assets/screenshots/admin-spotify.png)

Under **Configuration → Spotify Upload**, click **Check for updates** to compare the installed CLI with the latest release. Instapod runs `save-to-spotify --json update --check` and checks [GitHub Releases](https://github.com/spotify/save-to-spotify/releases) directly if the CLI is missing or cannot report the latest version. Checking leaves the installation unchanged. Click **Update CLI** to install an available update.

Open the **⋯** menu beside **Spotify Upload** to refresh the connection, reconnect Spotify or reinstall the current CLI. **Advanced settings** contains the CLI path, cover image path and **Wait until ready** option.

Headless auth uses:

```bash
save-to-spotify auth login --no-browser
```

The admin UI provides a Spotify login link and accepts the redirect URL that the CLI asks for. After the first login, `save-to-spotify` stores and refreshes its token automatically. Instapod stores that config under `data_dir/config` unless `XDG_CONFIG_HOME` is already set. For fully non-interactive auth, set `SAVE_TO_SPOTIFY_AUTH_TOKEN`.

```yaml
spotify_upload:
  enabled: true
  cli_path: "/data/bin/save-to-spotify"
  show_id: "spotify:show:..."
  language: "sv"
  summary: "Artikel från {{source}}"
  wait_for_ready: false
  episode_limit: 60
  auto_delete_oldest: false
```

Set `show_id` to keep uploading to the same show. With no ID, `new_show` creates a new show on each upload. If both fields are empty, the CLI uses its most recent show or creates one.

Instapod saves local audio and the episode record before starting an upload. If the process stops mid-upload, check the Spotify show before retrying. When no remote ID was saved, a retry requires confirmation because Spotify may have already created the episode. In **Episodes**, select **Failed** to see the error or **Unverified** to check a known episode ID without uploading again. On small screens, tap the warning icon.

#### When a Spotify show is full

Under **Configuration → Spotify Upload**, select the [episode limit for your plan](https://support.spotify.com/us/article/save-to-spotify/) and save. Choose **30** for Free or **60** for Premium (default). The CLI does not report your plan. The admin dashboard counts all episodes in the target show and compares that count with the limit you selected.

- **Ask each time** is the default. When an upload needs a slot, open **Episodes**, select **Review** (the clock with a chevron) in the Spotify column, then select **Review upload**. Check the title and date before selecting **Delete & upload**. Cancel leaves the upload pending. If a slot has opened, Instapod can upload without deleting anything.
- **Auto-delete the oldest episode** lets subsequent uploads remove one episode without asking. Choose the limit carefully. Instapod acts when the show reaches the configured count, before uploading the new file.

Instapod only removes the oldest Spotify episode it can match to its own uploads in that show. It keeps the local MP3 and RSS entry. If it cannot identify an eligible episode, or the count exceeds your chosen limit, it stops and reports the issue. If the replacement upload fails after deletion, the old Spotify copy is already gone. You can retry the new upload from **Episodes**.

The matching environment variables are `SPOTIFY_UPLOAD_EPISODE_LIMIT` and `SPOTIFY_UPLOAD_AUTO_DELETE_OLDEST`.

## API endpoints

| Method | Path | Description |
|---|---|---|
| `GET` | `/feed` | RSS podcast feed (XML) |
| `GET` | `/audio/episodes/:id.mp3` | Stream current audio for an episode |
| `GET` | `/audio/:filename` | Resolve a legacy filename for a registered episode |
| `GET` | `/:token/audio/episodes/:id.mp3` | Stream current audio with feed access protection |
| `GET` | `/:token/feed` | RSS podcast feed when feed access protection is enabled |
| `GET` | `/:token/audio/:filename` | Stream MP3 when feed access protection is enabled |
| `POST` | `/api/trigger` | Manually trigger a pipeline run when setup is complete |
| `GET` | `/api/imports` | Read recent runs, provider pauses, waiting articles and deleted episodes |
| `POST` | `/api/providers/:service/check` | Test the paused service with saved settings |
| `GET` | `/api/recovery` | List trusted local backup candidates and recovery status |
| `POST` | `/api/recovery/preview` | Check a backup ID and return a preview receipt |
| `POST` | `/api/recovery/restore` | Stage and apply a confirmed backup ID and receipt |
| `POST` | `/api/recovery/resume` | Verify a confirmed restore and resume work |
| `POST` | `/api/recovery/rollback` | Confirm rollback to the previous library |
| `POST` | `/api/imports/:id/retry` | Retry outstanding failures from a saved run up to the article limit |
| `POST` | `/api/imports/articles/:id/retry` | Retry a single failed bookmark immediately, including a paused one |
| `POST` | `/api/deleted/:id/reimport` | Re-import a deleted local episode without uploading to Spotify |
| `GET` | `/api/episodes` | Read the library, including Spotify and narration jobs |
| `POST` | `/api/episodes/:id/regenerate` | Queue replacement audio using a JSON body such as `{"voice":"sv-SE-MattiasNeural"}` |
| `GET` | `/healthz` | Public process liveness |
| `GET` | `/health` | Public [operational summary](#monitoring-instapod) |
| `GET` | `/api/health` | Authenticated summary and detailed diagnostics |
| `GET` | `/api/health?include=audio` | Include private file details and review IDs from the last scan in `diagnostics.disk.unreferencedFiles` |
| `GET`, `HEAD` | `/api/unreferenced-audio/:reviewId` | Preview a single recording. Supports a single byte range. |
| `DELETE` | `/api/unreferenced-audio/:reviewId` | Send `{"confirm":true}` to permanently remove one verified file immediately. The admin UI waits ten seconds before sending this request. |
| `GET` | `/api/onboarding/status` | Current setup readiness, blockers, and step status |
| `POST` | `/api/onboarding/test/instapaper` | Test Instapaper credentials from the setup form |
| `POST` | `/api/onboarding/test/translation` | Test translation API settings from the setup form |
| `GET` | `/api/spotify/status` | Check Spotify authentication and CLI versions. Add `?checkUpdates=1` to check for releases even before installation. |
| `POST` | `/api/spotify/install` | Install `save-to-spotify` from the admin UI |
| `POST` | `/api/spotify/update` | Update the installed CLI |
| `GET` | `/api/spotify/capacity` | Check the target show count, chosen limit and oldest eligible upload when full. A successful episode list clears a previous Spotify service warning. |
| `POST` | `/api/episodes/:id/spotify/retry` | Retry an upload or status check, or approve a pending replacement |
| `POST` | `/api/episodes/:id/spotify/handle` | Send the episode’s current `spotifyReviewId` as `reviewId` to acknowledge one saved error |
| `POST` | `/api/spotify/auth/start` | Start headless Spotify auth |
| `POST` | `/api/spotify/auth/complete` | Complete headless Spotify auth |

## Architecture

```
index.ts          → Express server + scheduler
scheduler.ts      → Spawns pipeline as child process (cron)
pipeline-runner.ts → Standalone pipeline script
worker.ts         → Fetch → parse → translate → TTS → save episode → optional Spotify upload → record run
regeneration.ts   → Replace one episode's audio with a new narration
onboarding.ts     → Setup readiness and runnable-config checks
spotify.ts        → save-to-spotify install/auth/upload wrapper
tts.ts            → Spawns TTS in child process
tts-worker.ts     → Isolated Edge or OpenAI-compatible synthesis
admin.ts          → Authenticated admin API routes
admin-ui/         → HTML, CSS and browser JavaScript
translator.ts     → OpenAI-compatible translation with retry
feed.ts           → RSS/iTunes XML generation
state.ts          → Atomic JSON updates shared by the server and worker
config.ts         → YAML config loader with draft/runnable validation
```

The pipeline runs in a **separate Node.js process** to keep the Express server responsive during long translation and TTS operations. The server and admin UI can start with draft config; scheduler and pipeline execution only start after runnable setup is complete.

## Tech stack

- **Runtime**: Node.js 24 in Docker
- **Language**: TypeScript
- **TTS**: Microsoft Edge TTS (`@andresaya/edge-tts`) or OpenAI-compatible audio APIs
- **Translation**: Any OpenAI-compatible chat completions API
- **Server**: Express
- **Scheduling**: node-cron
- **Auth**: OAuth 1.0a (Instapaper API)
- **Spotify upload**: Spotify `save-to-spotify` CLI
- **Containerization**: Docker (multi-stage build)

## License

[MIT](LICENSE)
