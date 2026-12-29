const DEFAULT_HOST = 'https://gitlab.com/*';
const isSite = pattern => /^https?:\/\/[^*/]+\/\*$/.test(pattern);
let queue = Promise.resolve();

async function attachToTab(tab, pattern) {
  const ping = () => chrome.tabs.sendMessage(tab.id, { type: 'guard-status' }, { frameId: 0 });
  const running = await ping().catch(() => null);
  if (running?.message) return running.message;
  const target = { tabId: tab.id };
  const [frame] = await chrome.scripting.executeScript({
    target, func: () => location.origin
  });
  if (frame.result + '/*' !== pattern) throw Error('Tab changed. Reopen the popup.');
  if (frame.documentId) target.documentIds = [frame.documentId];
  await chrome.scripting.insertCSS({ target, files: ['styles.css'] });
  await chrome.scripting.executeScript({ target, files: ['content.js'] });
  const reply = await ping();
  if (!reply?.message) throw Error('No response from MR Guard. Reload the tab.');
  return reply.message;
}

async function enable(pattern, activeOnly) {
  if (!isSite(pattern) || (pattern !== DEFAULT_HOST && !await chrome.permissions.contains({ origins: [pattern] }))) {
    throw Error('Site access not granted.');
  }
  if (pattern !== DEFAULT_HOST) {
    const scripts = await chrome.scripting.getRegisteredContentScripts();
    if (!scripts.some(script => script.id.startsWith('mr-guard-') && script.matches.includes(pattern))) {
      await chrome.scripting.registerContentScripts([{
        id: 'mr-guard-' + encodeURIComponent(pattern),
        matches: [pattern],
        js: ['content.js'],
        css: ['styles.css'],
        persistAcrossSessions: true
      }]);
    }
  }
  const tabs = await chrome.tabs.query(activeOnly ? { active: true, lastFocusedWindow: true } : { url: pattern });
  const matching = tabs.filter(tab => tab.url && new URL(tab.url).origin + '/*' === pattern);
  const results = await Promise.allSettled(matching.map(tab => attachToTab(tab, pattern)));
  const error = results.find(r => r.status === 'rejected');
  if (error) throw error.reason;
  return results[0]?.value || 'Site registered. Open a merge request.';
}

function enableHost(pattern, activeOnly = false) {
  const task = queue.then(() => enable(pattern, activeOnly));
  queue = task.catch(error => console.warn('MR Guard:', error.message));
  return task;
}
chrome.permissions.onAdded.addListener(({ origins = [] }) => {
  for (const pattern of origins.filter(isSite)) enableHost(pattern);
});
chrome.runtime.onMessage.addListener((request, sender, respond) => {
  if (request.type !== 'guard-enable' || sender.tab) return;
  enableHost(request.pattern, request.activeOnly).then(
    message => respond({ message }), error => respond({ error: error.message })
  );
  return true;
});
