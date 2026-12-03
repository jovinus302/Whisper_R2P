#!/usr/bin/env node
// Used by `emu.ps1 config`. Makes the running plugin on the emulator adopt the endpoint settings that were just
// written to its data.json, and save them.
//
// Why this exists: once a key is in Obsidian's keychain, the plugin loads it from there and ignores the one in
// data.json, so rewriting data.json alone cannot change the key. This asks the plugin itself (through the WebView's
// DevTools socket, forwarded to the given local port) to take the values and call saveSettings(), which also moves
// the keys into the keychain. No secret passes through this script; it only prints lengths and model names.
//
// Usage: node scripts/emu-apply-settings.mjs <port> <pluginId>
const [port, pluginId] = process.argv.slice(2);
const expression = `(async () => {
  const p = app.plugins.plugins[${JSON.stringify(pluginId)}];
  if (!p) return { loaded: false };
  const saved = JSON.parse(await app.vault.adapter.read(p.manifest.dir + '/data.json'));
  for (const section of ['transcribe', 'llm']) {
    const from = saved[section] || {};
    for (const k of Object.keys(from)) if (k !== 'apiKey' || from[k]) p.settings[section][k] = from[k];
  }
  await p.saveSettings();
  const s = p.settings;
  return {
    loaded: true,
    transcribe: { baseUrl: s.transcribe.baseUrl, keyLength: s.transcribe.apiKey.length, model: s.transcribe.model },
    llm: { baseUrl: s.llm.baseUrl, keyLength: s.llm.apiKey.length, summarizeModel: s.llm.summarizeModel, lightModel: s.llm.lightModel, adviseModel: s.llm.adviseModel },
  };
})()`;

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const page = targets.find((t) => t.type === 'page') ?? targets[0];
if (!page) throw new Error('no WebView page found on the DevTools port');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = () => reject(new Error('could not open the DevTools socket'));
});
const reply = await new Promise((resolve) => {
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id === 1) resolve(d);
  };
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
});
ws.close();
const details = reply.result?.exceptionDetails;
if (details) throw new Error(details.exception?.description ?? details.text);
const value = reply.result.result.value;
console.log(JSON.stringify(value));
if (!value.loaded) process.exitCode = 2;
