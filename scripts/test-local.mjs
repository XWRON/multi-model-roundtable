import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const backend = [
  'contract/verify-contract.mjs', 'contract/verify-freeze.mjs', 'contract/verify-types.mjs',
  'contract/audit-fixtures.mjs', 'contract/tests/audit-negative.mjs', 'contract/tests/port-negative.mjs',
  ...['m1-store', 'm2-adapter', 'm3-mainline', 'contract-v11', 'v111-final', 'v111-cursor', 'v111-recon',
    'v111-degrade', 'v111-recover-order', 'v111-projection-incomplete', 'v111-turnid', 'v111-controls',
    'v111-restart-lifecycle', 'v21-revision', 'review-flow',
    'phase3-3-backend', 'phase3-5-budget-recovery', 'local-mvp', 'phase3-10-backend',
    'phase4a1-deepseek-config', 'phase4b-cross-provider', 'v1-meeting-summary',
    'v1-summary-eligibility', 'v1-attachments', 'v1-image-input', 'v113-models', 'v114-summary', 'v115-onboarding'].map((name) => `phase05/tests/${name}.mjs`),
];
const suites = [
  ...backend.map((script) => ({ args: [script], cwd: root })),
  { args: ['phase05/tests/e2e.mjs', '--mock-only'], cwd: root },
  ...[['node_modules/typescript/bin/tsc', '--noEmit'], ['node_modules/vitest/vitest.mjs', 'run'],
    ['node_modules/vite/bin/vite.js', 'build']].map((args) => ({
    args, cwd: fileURLToPath(new URL('../frontend/', import.meta.url)),
  })),
];
let failed = 0;
for (const { args, cwd } of suites) {
  console.log('\nnode ' + args.join(' '));
  const result = spawnSync(process.execPath, args, { cwd, stdio: 'inherit' });
  if (result.status !== 0) {
    failed += 1;
    if (result.error) console.error(result.error.message);
  }
}
console.log(`\n套件通过 ${suites.length - failed}/${suites.length}`);
process.exitCode = failed ? 1 : 0;
