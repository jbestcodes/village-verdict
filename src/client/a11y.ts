/**
 * The game is drawn on a canvas, which keyboards and screen readers can't use. This mirrors each
 * screen into the page: a live region announces what's on screen, and real buttons (hidden until
 * focused) run the same actions as the canvas buttons.
 */

export type AccessibleAction = {
  label: string;
  onPress: () => void;
  disabled?: boolean;
};

const statusRegion = (): HTMLElement | null => document.getElementById('a11y-status');
const actionsRegion = (): HTMLElement | null => document.getElementById('a11y-actions');

let currentActions: AccessibleAction[] = [];
let renderedKey = '';

/** Updates the screen-reader announcement. Repeats are ignored, so call it as often as you like. */
export const announce = (text: string): void => {
  const region = statusRegion();
  if (region && region.textContent !== text) region.textContent = text;
};

/** Replaces the keyboard buttons. The DOM is only rebuilt when labels change, so focus isn't lost. */
export const setActions = (actions: AccessibleAction[]): void => {
  currentActions = actions;
  const key = JSON.stringify(actions.map((action) => [action.label, action.disabled ?? false]));
  if (key === renderedKey) return;
  renderedKey = key;

  const region = actionsRegion();
  if (!region) return;
  const hadFocus = region.contains(document.activeElement);
  region.replaceChildren(
    ...actions.map((action, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = action.label;
      button.disabled = action.disabled ?? false;
      button.addEventListener('click', () => currentActions[index]?.onPress());
      return button;
    })
  );
  if (hadFocus) region.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
};
