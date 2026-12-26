// Default Node entrypoint (backward-compatible). Browser bundlers resolve
// the `"browser"` export condition to `./dist/browser.js` with zero node:* imports.

export * from './node.js';
