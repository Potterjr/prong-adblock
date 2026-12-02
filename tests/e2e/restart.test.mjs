// Chrome resets the enabled rulesets to the manifest defaults when the extension is
// updated; the worker's setup() must re-apply the user's choice from storage. Here the
// choice is written to storage only (Chrome is not told), then the browser restarts
// with the same profile: whatever Chrome enables afterwards came from setup().

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const EXT = fileURLToPath(new URL('../../extension/', import.meta.url));
const profile = await mkdtemp(join(tmpdir(), 'prong-e2e-'));
after(() => rm(profile, { recursive: true, force: true }));

async function launch() {
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  return { context, worker };
}

const enabled = (worker) => worker.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets());

test('stored list choice is re-applied when the extension starts', async () => {
  let { context, worker } = await launch();
  await worker.evaluate(() => chrome.storage.local.set({ enabledLists: ['easylist', 'easyprivacy'] }));
  assert.deepEqual((await enabled(worker)).sort(), ['easylist', 'easylist_th', 'prong_fixes']); // Chrome not told yet
  await context.close();

  ({ context, worker } = await launch());
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !(await enabled(worker)).includes('easyprivacy')) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.deepEqual((await enabled(worker)).sort(), ['easylist', 'easyprivacy']);
  await context.close();
});
