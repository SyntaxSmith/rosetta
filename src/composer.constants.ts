// Current and legacy composer roots. Scope controls to the chat form.
const COMPOSER_ROOT = ':is(form[data-composer-placement], [data-chatgpt-composer])';

export const COMPOSER_EDITOR_SELECTOR =
  `${COMPOSER_ROOT} [contenteditable="true"], div#prompt-textarea, [contenteditable="true"]`;

// The submit type identifies send independently of the UI language. Voice and
// dictation controls in the same form have type="button".
export const SEND_BUTTON_SELECTOR =
  `${COMPOSER_ROOT} button[type="submit"], button[data-testid="send-button"]`;

export const STOP_BUTTON_SELECTOR =
  `${COMPOSER_ROOT} button[aria-label="停止"], button[data-testid="stop-button"]`;
