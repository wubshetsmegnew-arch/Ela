const fs = require('fs');
const path = require('path');

// GitHub Free Cloud Backup (Render ሲጠፋና ሲነሳ ዳታ እንዳይጠፋ)
const GITHUB_TOKEN = (process.env.GITHUB_TOKEN || '').trim();
const GITHUB_REPO = (process.env.GITHUB_REPO || 'wubshetmegnew-arch/Ela')
  .trim()
  .replace(/^\/+|\/+$/g, '');
const GITHUB_BRANCH = (process.env.GITHUB_BRANCH || 'main').trim() || 'main';
const REMOTE_PATH = 'data/store.json';

function encodeRepoPath(repoPath) {
  return String(repoPath || '')
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}

function initStorage({ storageDir, defaultStore, onAfterLoad, onAfterSave }) {
  fs.mkdirSync(storageDir, { recursive: true });
  const dataFile = path.join(storageDir, 'zina_bingo_data.json');
  const backupFile = path.join(storageDir, 'zina_bingo_data.bak.json');

  let store = structuredClone
    ? structuredClone(defaultStore)
    : JSON.parse(JSON.stringify(defaultStore));

  let remoteSha = null;
  let saveQueue = Promise.resolve();
  let remoteTimer = null;
  let initialLoadDone = false;

  function githubHeaders() {
    return {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
      'User-Agent': 'ZinaBingo-Storage'
    };
  }

  function parseStoreFile(filePath) {
    if (!fs.existsSync(filePath)) return null;
    const rawStr = fs.readFileSync(filePath, 'utf8');
    if (!rawStr || !rawStr.trim()) return null;
    const raw = JSON.parse(rawStr);
    if (!raw || typeof raw !== 'object') return null;
    return raw;
  }

  function applyParsedToStore(parsed) {
    if (!parsed || typeof parsed !== 'object') return;
    store.settings = { ...store.settings, ...(parsed.settings || {}) };
    store.users = parsed.users || {};
    store.requests = parsed.requests || {};
    store.claimedBonusUsers = {
      ...(store.claimedBonusUsers || {}),
      ...(parsed.claimedBonusUsers || {})
    };
  }

  function writeLocalNow(snapshotStr) {
    const tmpFile = `${dataFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpFile, snapshotStr, 'utf8');
    fs.renameSync(tmpFile, dataFile);
    fs.writeFileSync(backupFile, snapshotStr, 'utf8');
  }

  async function fetchRepoFileJson(repoPath) {
    if (!GITHUB_TOKEN || !GITHUB_REPO) return null;
    const encodedPath = encodeRepoPath(repoPath);
    const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${encodedPath}?ref=${encodeURIComponent(GITHUB_BRANCH)}`;
    const res = await fetch(url, { headers: githubHeaders() });

    if (res.status === 404) {
      return null;
    }
    if (!res.ok) {
      const errText = await res.text();
      console.error(`GitHub GET failed (${res.status}) [${GITHUB_REPO} @ ${GITHUB_BRANCH} / ${repoPath}]:`, errText);
      return null;
    }

    const json = await res.json();
    if (!json || !json.content) return { data: null, sha: json?.sha || null };
    const decoded = Buffer.from(json.content, 'base64').toString('utf8');
    return { data: JSON.parse(decoded), sha: json.sha || null };
  }

  async function pullFromGitHub() {
    const primary = await fetchRepoFileJson(REMOTE_PATH);
    if (primary && primary.sha) remoteSha = primary.sha;
    if (primary && primary.data) return primary.data;

    const legacyPaths = ['zina_bingo_data.json', 'zina_bingo_data.bak.json', 'data/zina_bingo_data.json'];
    for (const p of legacyPaths) {
      const legacy = await fetchRepoFileJson(p);
      if (legacy && legacy.data && legacy.data.users && Object.keys(legacy.data.users).length > 0) {
        return legacy.data;
      }
    }
    return null;
  }

  async function pushToGitHub(snapshotStr) {
    if (!GITHUB_TOKEN || !GITHUB_REPO || !initialLoadDone) {
      console.warn('GitHub push skipped: missing token/repo or initial load not finished.');
      return;
    }

    const encodedPath = encodeRepoPath(REMOTE_PATH);
    const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${encodedPath}`;
    const body = {
      message: `sync store ${new Date().toISOString()}`,
      content: Buffer.from(snapshotStr, 'utf8').toString('base64'),
      branch: GITHUB_BRANCH
    };
    if (remoteSha) body.sha = remoteSha;

    const res = await fetch(url, {
      method: 'PUT',
      headers: githubHeaders(),
      body: JSON.stringify(body)
    });

    if (res.ok) {
      const json = await res.json();
      if (json && json.content && json.content.sha) {
        remoteSha = json.content.sha;
      }
      console.log(`Synced store to GitHub (${GITHUB_REPO} [${GITHUB_BRANCH}]):`, REMOTE_PATH);
    } else if (res.status === 409 || res.status === 422) {
      const latest = await fetchRepoFileJson(REMOTE_PATH);
      if (latest && latest.sha) remoteSha = latest.sha;
      if (remoteSha) {
        body.sha = remoteSha;
        const retry = await fetch(url, {
          method: 'PUT',
          headers: githubHeaders(),
          body: JSON.stringify(body)
        });
        if (retry.ok) {
          const rJson = await retry.json();
          if (rJson && rJson.content && rJson.content.sha) {
            remoteSha = rJson.content.sha;
          }
          console.log('Synced store to GitHub after SHA refresh:', REMOTE_PATH);
        } else {
          console.error('GitHub push retry failed:', retry.status, await retry.text());
        }
      }
    } else {
      const errText = await res.text();
      console.error(
        `GitHub push failed: ${res.status} (url=${url}, branch=${GITHUB_BRANCH}, tokenPrefix=${GITHUB_TOKEN.slice(0, 8)}...)`,
        errText
      );
    }
  }

  function scheduleRemotePush(snapshotStr) {
    if (!GITHUB_TOKEN || !GITHUB_REPO || !initialLoadDone) return;
    clearTimeout(remoteTimer);
    remoteTimer = setTimeout(() => {
      pushToGitHub(snapshotStr).catch((e) => {
        console.error('GitHub storage sync error:', e.message);
      });
    }, 1500);
  }

  function loadLocal() {
    try {
      const primary = parseStoreFile(dataFile);
      const backup = parseStoreFile(backupFile);
      const pCount = primary && primary.users ? Object.keys(primary.users).length : 0;
      const bCount = backup && backup.users ? Object.keys(backup.users).length : 0;
      const chosen = pCount === 0 && bCount > 0 ? backup : primary || backup;
      if (chosen) {
        applyParsedToStore(chosen);
        if (typeof onAfterLoad === 'function') onAfterLoad(store, backup);
      }
    } catch (err) {
      console.error('Failed to load local store:', err.message);
      try {
        const backup = parseStoreFile(backupFile);
        if (backup) {
          applyParsedToStore(backup);
          if (typeof onAfterLoad === 'function') onAfterLoad(store, backup);
        }
      } catch (bErr) {
        console.error('Failed to load backup store:', bErr.message);
      }
    }
  }

  async function loadAll() {
    loadLocal();
    try {
      const remoteData = await pullFromGitHub();
      const localCount = Object.keys(store.users || {}).length;
      const remoteCount = remoteData && remoteData.users ? Object.keys(remoteData.users).length : 0;
      if (remoteData && (remoteCount > 0 || localCount === 0)) {
        applyParsedToStore(remoteData);
        if (typeof onAfterLoad === 'function') onAfterLoad(store, null);
        writeLocalNow(JSON.stringify(store, null, 2));
        console.log('Restored store from GitHub backup.');
      }
    } catch (err) {
      console.error('Failed to pull remote store:', err.message);
    } finally {
      initialLoadDone = true;
    }
    return store;
  }

  function saveStore() {
    let snapshotStr;
    try {
      snapshotStr = JSON.stringify(store, null, 2);
    } catch (err) {
      console.error('Failed to serialize store:', err.message);
      return Promise.resolve();
    }

    saveQueue = saveQueue
      .then(() => {
        writeLocalNow(snapshotStr);
        scheduleRemotePush(snapshotStr);
        if (typeof onAfterSave === 'function') onAfterSave(store);
      })
      .catch((err) => {
        console.error('Failed to save store:', err.message);
        try {
          writeLocalNow(snapshotStr);
        } catch (retryErr) {
          console.error('Retry save store failed:', retryErr.message);
        }
      });

    return saveQueue;
  }

  loadLocal();

  return {
    store,
    loadAll,
    saveStore
  };
}

module.exports = { initStorage };
