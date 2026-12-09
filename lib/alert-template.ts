/**
 * Telegram alert message templates.
 *
 * Both alert types let an operator replace the built-in text with their own
 * template through an environment variable. A template is plain text with
 * `{placeholder}` tokens; unknown tokens are left untouched so a typo in a
 * placeholder shows up in the message instead of silently disappearing.
 *
 * Environment variables cannot hold easy-to-edit line breaks everywhere, so a
 * literal backslash-n in the value becomes a newline.
 */
export type AlertTemplateVars = Readonly<Record<string, string>>;

const PLACEHOLDER = /\{([a-zA-Z0-9_]+)\}/g;

/** Look placeholders up case-insensitively, so `{Exchange}` works like `{exchange}`. */
export function renderAlertTemplate(template: string, vars: AlertTemplateVars): string {
  const lookup = new Map<string, string>();
  for (const [key, value] of Object.entries(vars)) lookup.set(key.toLowerCase(), value);
  return template.replace(PLACEHOLDER, (match, name: string) => lookup.get(name.toLowerCase()) ?? match);
}

/**
 * Read a template from the environment. Blank values mean "use the built-in
 * text"; `\n` escapes become real newlines and the result is trimmed.
 */
export function parseMessageTemplate(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\\r\\n|\\n/g, "\n").replace(/\\t/g, "\t").trim();
  return text.length ? text : null;
}

/**
 * Insert a placeholder where the caret sits, replacing any selection. A space
 * is added automatically so a chip never glues onto the word before it, and
 * the returned caret sits right after the inserted token.
 */
export function insertTemplateVariable(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  variable: string,
  maxLength?: number,
): { text: string; caret: number } {
  const limit = typeof maxLength === "number" && maxLength > 0 ? maxLength : Infinity;
  const from = Math.max(0, Math.min(selectionStart, text.length));
  const to = Math.max(from, Math.min(selectionEnd, text.length));
  const before = text.slice(0, from);
  const prefix = before.length > 0 && !/\s$/.test(before) ? " " : "";
  const inserted = `${prefix}${variable}`.slice(0, Math.max(0, limit - before.length));
  return { text: `${before}${inserted}${text.slice(to)}`.slice(0, limit), caret: from + inserted.length };
}
