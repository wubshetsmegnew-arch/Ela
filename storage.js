const fs = require('fs');
const path = require('path');

// GitHub Free Cloud Backup (Render ሲጠፋና ሲነሳ ዳታ እንዳይጠፋ)
// በ Render Environment Variables ላይ እነዚህን 3 ነገሮች ብታስገባ በነፃ GitHub ላይ ይቀመጣል፦
// GITHUB_TOKEN = የGitHub Personal Access Token (repo ፍቃድ ያለው)
// GITHUB_REPO  = wubshetmegnew-arch/Ela (ወይም የአንተ owner/repo)
// GITHUB_BRANCH = main
const GITHUB_TOKEN = (process.env.GITHUB_TOKEN || '').trim();
const GITHUB_REPO = (process.env.GITHUB_REPO || 'wubshetmegnew-arch/Ela').trim();
const GITHUB_BRANCH = (process.env.GITHUB_BRANCH || 'main').trim();
const REMOTE_PATH = 'data/store.json';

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

  async function pullFromGitHub() {
    if (!GITHUB_TOKEN || !GITHUB_REPO) return null;
    const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${REMOTE_PATH}?ref=${encodeURIComponent(GITHUB_BRANCH)}`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${GITHUB_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'ZinaBingo-Storage'
      }
    });
    if (!res.ok) return null;
    const json = await res.json();
    if (json && json.sha) remoteSha = json.sha;
    if (!json || !json.content) return null;
    const decoded = Buffer.from(json.content, 'base64').toString('utf8');
    return JSON.parse(decoded);
  }

  async function pushToGitHub(snapshotStr) {
    if (!GITHUB_TOKEN || !GITHUB_REPO) return;
    const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${REMOTE_PATH}`;
    const body = {
      message: `sync store ${new Date().toISOString()}`,
      content: Buffer.from(snapshotStr, 'utf8').toString('base64'),
      branch: GITHUB_BRANCH
    };
    if (remoteSha) body.sha = remoteSha;

    const res = await fetch(url, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${GITHUB_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'ZinaBingo-Storage'
      },
      body: JSON.stringify(body)
    });

    if (res.ok) {
      const json = await res.json();
      if (json && json.content && json.content.sha) {
        remoteSha = json.content.sha;
      }
    } else if (res.status === 409 || res.status === 422) {
      // SHA conflict ከሆነ የቅርብ ጊዜውን sha አምጥተህ እንደገና ሞክር
      await pullFromGitHub();
      if (remoteSha) {
        body.sha = remoteSha;
        const retry = await fetch(url, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${GITHUB_TOKEN}`,
            Accept: 'application/vnd.github+json',
            'Content-Type': 'application/json',
            'User-Agent': 'ZinaBingo-Storage'
          },
          body: JSON.stringify(body)
        });
        if (retry.ok) {
          const rJson = await retry.json();
          if (rJson && rJson.content && rJson.content.sha) {
            remoteSha = rJson.content.sha;
          }
        }
      }
    }
  }

  function scheduleRemotePush(snapshotStr) {
    if (!GITHUB_TOKEN || !GITHUB_REPO) return;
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

