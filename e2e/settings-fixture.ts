import { test as base } from '@playwright/test';

export { expect } from '@playwright/test';

// Opening Settings probes local executables and public registries. Program tests supply their own list.
export const test = base.extend({
  page: async ({ page }, use) => {
    await page.route('**/api/settings/agent-programs', route => route.fulfill({ json: { programs: [] } }));
    await use(page);
  },
});
