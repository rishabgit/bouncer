/** @vitest-environment happy-dom */
import { beforeEach, expect, it, vi } from 'vitest';
import { createBounceMenu } from '../../src/content/bounce-menu.js';

let container: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren(container = document.createElement('div'));
});
async function flush(): Promise<void> { for (let i = 0; i < 10; i++) await Promise.resolve(); }
const choices = () => [...container.querySelectorAll<HTMLElement>('.ff-bounce-choice')];
const input = () => container.querySelector<HTMLInputElement>('.ff-bounce-input')!;
const error = () => container.querySelector<HTMLElement>('.ff-bounce-error')!;
function submit(value: string): void {
  input().value = value;
  container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
}

it('bounces on one click of a filter', () => {
  const bounce = vi.fn(async () => {});
  createBounceMenu(container, ['political outrage', 'crypto price hype'], true, bounce);
  choices()[1].click();
  expect(bounce).toHaveBeenCalledExactlyOnceWith('crypto price hype');
});

it('trims a new filter and ignores a blank one', () => {
  const bounce = vi.fn(async () => {});
  createBounceMenu(container, [], true, bounce);
  submit('  \t ');
  expect(bounce).not.toHaveBeenCalled();
  submit('  crypto price hype  ');
  expect(bounce).toHaveBeenCalledExactlyOnceWith('crypto price hype');
});

it('saves once at a time, then keeps the draft and allows another try after a failure', async () => {
  let reject!: (error: Error) => void;
  const bounce = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
  createBounceMenu(container, ['political outrage'], true, bounce);
  submit('crypto price hype');
  choices()[0].click();
  expect(bounce).toHaveBeenCalledOnce();
  reject(new Error('Synthetic failure'));
  await flush();
  expect(input().value).toBe('crypto price hype');
  expect(error()).toMatchObject({ hidden: false, textContent: 'Couldn’t save. Try again.' });
  choices()[0].click();
  expect(bounce).toHaveBeenCalledTimes(2);
  expect(error().hidden).toBe(true);
});

it('moves with the arrow keys and has no field when the list is full', () => {
  const menu = createBounceMenu(container, ['a', 'b'], true, async () => {});
  const press = (key: string) => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  menu.focus();
  expect(document.activeElement).toBe(choices()[0]);
  press('ArrowUp');
  expect(document.activeElement).toBe(input());
  press('ArrowDown');
  press('ArrowDown');
  expect(document.activeElement).toBe(choices()[1]);
  createBounceMenu(container, ['a', 'b'], false, async () => {});
  expect(input()).toBeNull();
});
