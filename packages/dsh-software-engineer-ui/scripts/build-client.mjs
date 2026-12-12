import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// A dependency-free linker for these deliberately import-free browser modules.
// Keep Node-only observer/transport code out of the browser artifact.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const modules = await Promise.all(['core', 'viewmodel', 'messages', 'graph', 'view', 'client'].map(async name => {
  const source = await readFile(path.join(root, `dist/src/${name}.js`), 'utf8');
  return source.replace(/^import[\s\S]*?from\s+["'][^"']+["'];\s*/gm, '').replace(/^export /gm, '');
}));
const entry = await readFile(path.join(root, 'src/browser.js'), 'utf8');
const css = await readFile(path.join(root, 'src/view.module.css'), 'utf8');
// Existing HTML renderer uses stable class names, not CSS-module hashes. Scope
// every selector under this component inside a cascade layer to avoid leaking into DSH.
const scopedCss = `@layer se-panel {\n@scope ([data-se-workflow]) {\n${css}\n}\n}`;
for (const id of ['dsh-software-engineer', 'dsh-software-engineer-ui']) {
  const output = `window.__ModuleLoader__.load({id:${JSON.stringify(id)},factory(require){\nconst React = require('react');\nconst PANEL_CSS = ${JSON.stringify(scopedCss)};\n${modules.join('\n')}\n${entry}\nreturn { inject: ['slots', 'sidebarRightTabs', 'locale'], apply: applyBrowser };\n}});\n`;
  await writeFile(path.join(root, id === 'dsh-software-engineer' ? 'dist/client.js' : 'dist/client-standalone.js'), output);
}
