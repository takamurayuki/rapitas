/**
 * verify-save-port.test
 *
 * Without a registered save the port refuses (fail closed); with one it hands
 * back exactly that function.
 */
import { expect, test } from 'bun:test';
import { getVerifyFileSaver, registerVerifyFileSaver } from './verify-save-port';

test('refuses before registration and returns the registered save afterwards', async () => {
  expect(() => getVerifyFileSaver()).toThrow('登録されていません');

  const saver = async () => ({ success: true });
  registerVerifyFileSaver(saver);

  expect(getVerifyFileSaver()).toBe(saver);
});
