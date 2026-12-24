/** The menu behind a post's Bounce button: saved filters, likeliest first, then a new one. */
export interface BounceMenu {
  focus(): void;
  fail(message: string): void;
}

export function createBounceMenu(
  container: HTMLElement,
  filters: readonly string[],
  canAdd: boolean,
  /** Resolves once the post is hidden or the failure has been shown. */
  onBounce: (phrase: string) => Promise<void>,
): BounceMenu {
  let saving = false;
  const error = document.createElement('div');
  error.className = 'ff-bounce-error';
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const fail = (message: string) => { error.textContent = message; error.hidden = false; };
  const pick = (phrase: string) => {
    if (saving || !phrase) return;
    saving = true;
    error.hidden = true;
    onBounce(phrase).catch(() => fail('Couldn’t save. Try again.')).finally(() => { saving = false; });
  };

  const choices = filters.map(phrase => {
    const choice = document.createElement('button');
    choice.type = 'button';
    choice.className = 'ff-bounce-choice';
    choice.textContent = phrase;
    choice.addEventListener('click', event => { event.stopPropagation(); pick(phrase); });
    return choice;
  });
  const stops: HTMLElement[] = [...choices];
  container.replaceChildren(...choices);
  if (canAdd) {
    const form = document.createElement('form');
    form.className = 'ff-bounce-form';
    const plus = document.createElement('span');
    plus.textContent = '+';
    plus.setAttribute('aria-hidden', 'true');
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'ff-bounce-input';
    input.autocomplete = 'off';
    input.setAttribute('aria-label', 'New filter');
    input.addEventListener('input', () => { error.hidden = true; });
    form.addEventListener('submit', event => {
      event.preventDefault();
      event.stopPropagation();
      pick(input.value.trim());
    });
    form.append(plus, input);
    container.append(form);
    stops.push(input);
  }
  container.append(error);
  container.addEventListener('keydown', event => {
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!step || event.isComposing) return;
    event.preventDefault();
    const at = stops.indexOf(document.activeElement as HTMLElement);
    stops[(at + step + stops.length) % stops.length]?.focus({ preventScroll: true });
  });
  return { focus: () => stops[0]?.focus({ preventScroll: true }), fail };
}
