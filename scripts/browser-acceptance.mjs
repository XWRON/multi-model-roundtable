if (process.env.ROUNDTABLE_BROWSER) process.env.ROUND_BROWSER_BINARY ??= process.env.ROUNDTABLE_BROWSER;
if (process.env.ROUNDTABLE_SCREENSHOTS) process.env.ROUND_BROWSER_OUTPUT ??= process.env.ROUNDTABLE_SCREENSHOTS;
await import('../frontend/tests/browser-acceptance.mjs');
