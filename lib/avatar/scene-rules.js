// The same local manifest feeds WebKit, the native menu and the package builder.
// Use fetch instead of JSON import attributes on older WebKit hosts.
const url = new URL('./scene-rules.json', import.meta.url);
const data = url.protocol === 'file:' && typeof process !== 'undefined' && process.versions?.node
  ? JSON.parse(await (await import('node:fs/promises')).readFile(url, 'utf8'))
  : await (await fetch(url)).json();
export const sceneModes = Object.freeze(data.map(row => Object.freeze(row)));
export const models = Object.freeze(Object.fromEntries(sceneModes.filter(row => row.model).map(row => [row.id, row.model])));
export const isScene = id => typeof id === 'string' && Object.hasOwn(models, id);
export const isMode = id => id === 'auto' || isScene(id);
