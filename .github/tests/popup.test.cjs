const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const read = name => readFileSync(__dirname + '/../../' + name, 'utf8');

async function popup(url) {
  let added, handle, running = false;
  const injected = [], openTabs = url ? [{id:5, url}] : [];
  const origins = new Set(['https://gitlab.com/*']);
  const scripts = new Map();
  const permissions = {
    onAdded: {addListener(fn) { added = fn; }},
    getAll: async () => ({ origins: [...origins] }),
    request: async ({ origins: [host] }) => !!origins.add(host),
    contains: async ({ origins: [host] }) => origins.has(host),
    remove: async ({ origins: [host] }) => origins.delete(host)
  };
  const scripting = {
    insertCSS: async () => injected.push('styles.css'),
    executeScript: async ({files}) => {
      if (!files) return [{documentId:'doc', result:'https://example.org'}];
      injected.push(...files);
      running = true;
    },
    getRegisteredContentScripts: async () => [...scripts.values()],
    registerContentScripts: async ([script]) => scripts.set(script.id, script),
    unregisterContentScripts: async ({ ids: [id] }) => scripts.delete(id)
  };
  const element = () => ({
    style: {}, value: '', elements: [], children: [], addEventListener() {}, setAttribute() {},
    append(child) { this.children.push(child); },
    replaceChildren() { this.children = []; }
  });
  const ids = new Map([...read('popup.html').matchAll(/ id="([^"]+)"/g)].map(m => [m[1], element()]));
  const document = { createElement: element, getElementById: id => ids.get(id), addEventListener: (_, fn) => fn() };
  const chrome = {
    permissions, scripting, storage: { sync: { get() {} } },
    runtime: {
      onMessage: {addListener(fn) { handle = fn; }},
      sendMessage: msg => new Promise(resolve => handle(msg, {}, resolve))
    },
    tabs: {
      query: async () => openTabs,
      sendMessage: async () => {
        if (!running) throw Error('No receiver');
        return {message:'Running'};
      }
    }
  };
  runInNewContext(read('background.js'), {URL, chrome});
  runInNewContext(read('popup.js'), {document, URL, chrome});
  await new Promise(setImmediate);
  return {
    input: ids.get('instance-input'), row: ids.get('instance-row'),
    added, injected, openTabs, chrome, origins, scripts, permissions, scripting, status: ids.get('instance-status'),
    add(host) {
      ids.get('instance-input').value = host;
      return ids.get('instances').onsubmit({ preventDefault() {} });
    },
    remove: () => ids.get('instance-list').children[0].children.at(-1).onclick()
  };
}

test('GitLab.com stays static and invalid hosts never request access', async () => {
  const p = await popup();
  assert.deepEqual(JSON.parse(read('manifest.json')).content_scripts[0].matches, ['https://gitlab.com/*']);
  p.permissions.request = async () => { p.requested = true; };
  for (const host of ['gitlab.com', '*.example.org', '%2a.example.org', 'http://example.org', 'user@host', 'host/path']) {
    await p.add(host);
    assert.equal(p.requested, undefined, host);
  }
});

test('distinct hosts coexist and removal only affects the selected host', async () => {
  const p = await popup();
  for (const host of ['a.b.org', 'https://A.B.org/', 'a-b.org', 'http://localhost', 'https://localhost']) await p.add(host);
  assert.equal(p.scripts.size, 4);
  await p.remove();
  assert.equal(p.origins.has('https://a.b.org/*'), false);
  assert.equal(p.scripts.size, 3);
  assert.ok(p.origins.has('https://a-b.org/*'));
});

test('denied permission skips registration', async () => {
  const p = await popup();
  p.permissions.request = async () => false;
  await p.add('example.org');
  assert.match(p.status.textContent, /denied/);
  assert.equal(p.scripts.size, 0);
});

test('failed revocation is visible and removal can be retried', async () => {
  const p = await popup();
  await p.add('example.org');
  const remove = p.permissions.remove;
  p.permissions.remove = async () => false;
  await p.remove();
  assert.match(p.status.textContent, /revoke/);
  p.permissions.remove = remove;
  await p.remove();
  assert.equal(p.scripts.size, 0);
});

test('registration errors leave a removable permission', async () => {
  const p = await popup();
  p.scripting.registerContentScripts = async () => { throw new Error('Registration failed'); };
  await p.add('example.org');
  assert.equal(p.status.textContent, 'Registration failed');
  await p.remove();
  assert.deepEqual([...p.origins], ['https://gitlab.com/*']);
});

test('unregistration can be retried after access is already revoked', async () => {
  const p = await popup();
  await p.add('example.org');
  const unregister = p.scripting.unregisterContentScripts;
  p.scripting.unregisterContentScripts = async () => { throw new Error('Unregistration failed'); };
  await p.remove();
  assert.equal(p.status.textContent, 'Unregistration failed');
  p.scripting.unregisterContentScripts = unregister;
  await p.remove();
  assert.equal(p.scripts.size, 0);
});

test('permission event survives popup closure and attaches only once to open tabs', async () => {
  const p = await popup();
  const pattern = 'https://example.org/*';
  p.openTabs.push({id:5, url:'https://example.org/group/project/-/merge_requests/1'});
  p.origins.add(pattern);
  p.added({origins:[pattern]});
  await new Promise(setImmediate);
  assert.equal(p.scripts.size, 1);
  assert.deepEqual(p.injected, ['styles.css','content.js']);
  await p.add('example.org');
  assert.equal(p.injected.length, 2);
});

test('an existing registration without a running script is repaired', async () => {
  const p = await popup();
  await p.add('example.org');
  p.openTabs.push({id:5, url:'https://example.org/'});
  const result = await p.chrome.runtime.sendMessage({type:'guard-enable',pattern:'https://example.org/*',activeOnly:true});
  assert.equal(result.message, 'Running');
  assert.deepEqual(p.injected, ['styles.css','content.js']);
});

test('no script injected when the tab changes origin', async () => {
  const p = await popup();
  p.openTabs.push({id:5, url:'https://other.org/'});
  await p.add('other.org');
  assert.match(p.status.textContent, /Tab changed/);
  assert.equal(p.injected.length,0);
});

test('prefill only the origin without granting access, hide after Add, restore after removal', async () => {
  const p = await popup('https://example.org/group/repo/-/merge_requests/7?private=yes#note');
  assert.equal(p.input.value, 'https://example.org');
  assert.equal(p.row.style.display, '');
  assert.equal(p.origins.size, 1);
  assert.equal(p.scripts.size, 0);
  await p.add(p.input.value);
  assert.equal(p.row.style.display, 'none');
  await p.remove();
  assert.equal(p.row.style.display, '');
  assert.equal(p.input.value, 'https://example.org');
});

test('hide the row on GitLab.com and leave manual input available on restricted pages', async () => {
  assert.equal((await popup('https://gitlab.com/group/project')).row.style.display, 'none');
  const p = await popup('chrome://extensions/');
  assert.equal(p.row.style.display, '');
  assert.equal(p.input.value, '');
  assert.equal((await popup('http://localhost:8080/a')).input.value, 'http://localhost:8080');
});
