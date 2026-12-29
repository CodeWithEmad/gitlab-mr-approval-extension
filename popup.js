const DEFAULT_BRANCHES = ['main', 'master', 'production', 'development', 'dev', 'staging', 'nightly'];
const DEFAULT_APPROVALS = 1;
const DEFAULT_ACTIONS = ['Reviewer', 'Channels', 'DevOps'];

// ── Tag widget ───────────────────────────────────────────────────────────────

function createTagWidget(boxId, inputId, items) {
  const box = document.getElementById(boxId);
  const input = document.getElementById(inputId);
  let tags = [...items];

  function render() {
    // Remove existing tag elements (keep the input)
    box.querySelectorAll('.tag').forEach(el => el.remove());

    tags.forEach((tag, index) => {
      const tagEl = document.createElement('span');
      tagEl.className = 'tag';
      tagEl.textContent = tag;

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.setAttribute('aria-label', `Remove ${tag}`);
      removeBtn.textContent = '×';
      removeBtn.addEventListener('click', () => {
        tags.splice(index, 1);
        render();
      });

      tagEl.appendChild(removeBtn);
      box.insertBefore(tagEl, input);
    });
  }

  function addTag(value) {
    const trimmed = value.trim().replace(/,+$/, '');
    if (trimmed && !tags.includes(trimmed)) {
      tags.push(trimmed);
      render();
    }
    input.value = '';
  }

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addTag(input.value);
    } else if (e.key === 'Backspace' && input.value === '' && tags.length > 0) {
      tags.pop();
      render();
    }
  });

  input.addEventListener('blur', () => {
    if (input.value.trim()) addTag(input.value);
  });

  // Clicking anywhere in the box focuses the input
  box.addEventListener('click', () => input.focus());

  render();

  return { getTags: () => [...tags] };
}

// ── Main ─────────────────────────────────────────────────────────────────────

let branchWidget, actionWidget;

document.addEventListener('DOMContentLoaded', () => {
  const approvalsInput = document.getElementById('required-approvals');
  const approvalsLabel = document.getElementById('approvals-label');

  function updateApprovalsLabel(value) {
    const n = parseInt(value, 10);
    approvalsLabel.textContent = (n === 1 ? 'approval' : 'approvals') + ' before merge';
  }

  approvalsInput.addEventListener('input', () => updateApprovalsLabel(approvalsInput.value));

  chrome.storage.sync.get(
    {
      criticalBranches: DEFAULT_BRANCHES,
      requiredApprovals: DEFAULT_APPROVALS,
      requiredActions: DEFAULT_ACTIONS,
    },
    (settings) => {
      approvalsInput.value = settings.requiredApprovals;
      updateApprovalsLabel(settings.requiredApprovals);
      branchWidget = createTagWidget('branches-box', 'branch-input', settings.criticalBranches);
      actionWidget = createTagWidget('actions-box', 'action-input', settings.requiredActions);
    }
  );

  document.getElementById('save-btn').addEventListener('click', () => {
    const approvals = parseInt(document.getElementById('required-approvals').value, 10);

    chrome.storage.sync.set(
      {
        criticalBranches: branchWidget.getTags(),
        requiredApprovals: isNaN(approvals) || approvals < 1 ? DEFAULT_APPROVALS : approvals,
        requiredActions: actionWidget.getTags(),
      },
      () => {
        const toast = document.getElementById('toast');
        const saveBtn = document.getElementById('save-btn');
        toast.style.display = 'block';
        saveBtn.style.display = 'none';
        setTimeout(() => {
          toast.style.display = 'none';
          saveBtn.style.display = '';
        }, 2000);
      }
    );
  });
});

function instancePattern(value) {
  const host = value.trim();
  if (!/^(?:https?:\/\/)?[^\s/?#@*\\]+\/?$/i.test(host)) {
    throw new Error('Enter a single host without credentials, paths or wildcards.');
  }
  const url = new URL(host.includes('://') ? host : 'https://' + host);
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) {
    throw new Error('Use HTTPS except on localhost.');
  }
  if (url.hostname.includes('*')) throw new Error('Wildcards are not allowed.');
  if (url.origin === 'https://gitlab.com') throw new Error('GitLab.com is already included.');
  return url.origin + '/*';
}

document.addEventListener('DOMContentLoaded', () => {
  const form = document.getElementById('instances');
  const input = document.getElementById('instance-input');
  const list = document.getElementById('instance-list');
  const status = document.getElementById('instance-status');
  const { permissions, scripting } = chrome;
  const row = document.getElementById('instance-row');
  const tabStatus = document.getElementById('guard-tab-status');
  let currentPattern = '';

  async function render() {
    const scripts = await scripting.getRegisteredContentScripts();
    const { origins = [] } = await permissions.getAll();
    const hosts = new Set(origins.filter(pattern =>
      /^https?:\/\/[^*/]+\/\*$/.test(pattern) && pattern !== 'https://gitlab.com/*'
    ));
    const registered = scripts.filter(script => script.id.startsWith('mr-guard-'));
    registered.forEach(script => hosts.add(script.matches[0]));
    const included = currentPattern === 'https://gitlab.com/*' ||
      (origins.includes(currentPattern) && registered.some(s => s.matches.includes(currentPattern)));
    row.style.display = included ? 'none' : '';
    input.required = !included;
    if (!included && currentPattern && !input.value) input.value = currentPattern.slice(0, -2);
    list.replaceChildren();
    for (const pattern of hosts) {
      const script = registered.find(item => item.matches[0] === pattern);
      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.textContent = pattern.slice(0, -2);
      if (!script || !origins.includes(pattern)) tag.append(' (inactive, add again)');
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label', 'Remove ' + tag.textContent);
      remove.onclick = () => change(async () => {
        const access = { origins: [pattern] };
        if (await permissions.contains(access) && !await permissions.remove(access)) {
          throw new Error('Could not revoke site access.');
        }
        if (script) await scripting.unregisterContentScripts({ ids: [script.id] });
        tabStatus.textContent = '';
      });
      tag.append(remove);
      list.append(tag);
    }
  }

  async function change(action) {
    for (const control of form.elements) control.disabled = true;
    try {
      status.textContent = await action() || 'Reload open GitLab tabs to apply changes.';
    } catch (error) {
      status.textContent = error.message;
    } finally {
      await render().catch(error => { status.textContent = error.message; });
      for (const control of form.elements) control.disabled = false;
    }
  }

  form.onsubmit = event => {
    event.preventDefault();
    return change(async () => {
      const pattern = instancePattern(input.value);
      if (!await permissions.request({ origins: [pattern] })) throw new Error('Site access denied.');
      tabStatus.textContent = await enableSite(pattern);
      input.value = '';
      return 'Site access granted.';
    });
  };

  async function initHosts() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.url || !/^https?:/.test(tab.url)) return;
    const { origin, protocol, hostname } = new URL(tab.url);
    if (protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(hostname)) return;
    currentPattern = origin + '/*';
    const { origins = [] } = await permissions.getAll();
    if (currentPattern === 'https://gitlab.com/*' || origins.includes(currentPattern)) {
      tabStatus.textContent = await enableSite(currentPattern, true);
    }
  }

  initHosts().catch(error => { status.textContent = error.message; })
    .then(render).catch(error => {
      row.style.display = '';
      status.textContent = error.message;
    });
});

async function enableSite(pattern, activeOnly = false) {
  const reply = await chrome.runtime.sendMessage({ type: 'guard-enable', pattern, activeOnly });
  if (reply.error) throw Error(reply.error);
  return reply.message;
}
