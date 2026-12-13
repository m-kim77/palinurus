import { expect, test } from './fixtures';

test('keep the draft without a connected model', async ({ openPanel }) => {
  const { page } = await openPanel('data:text/html,Example', { providers: [] });
  const input = page.getByTestId('chat-input');
  await input.fill('keep my draft');
  await page.getByTestId('send').click();
  await expect(page.getByText('설정 탭에서 먼저 모델을 연결하세요.')).toBeVisible();
  await expect(input).toHaveValue('keep my draft');
});
