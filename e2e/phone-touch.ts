import type { Page } from '@playwright/test';

export function touchScreen(page: Page) {
  const connection = page.context().newCDPSession(page);
  async function send(type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', points: number[][]) {
    const client = await connection;
    await client.send('Input.dispatchTouchEvent', {
      type, touchPoints: points.map(([x, y], id) => ({ x, y, id })),
    });
  }
  return {
    start: (...points: number[][]) => send('touchStart', points),
    move: (...points: number[][]) => send('touchMove', points),
    end: () => send('touchEnd', []),
    cancel: () => send('touchCancel', []),
    detach: async () => (await connection).detach(),
  };
}

export async function backFromChat(page: Page) {
  const finger = touchScreen(page);
  try {
    const y = Math.round(page.viewportSize()!.height * 0.45);
    await finger.start([285,y]);
    await finger.move([160,y]);
    await finger.move([50,y]);
    await finger.end();
    await page.locator('.workspace-root[data-home=true]').waitFor({timeout:2400});
  } finally {
    await finger.detach();
  }
}
