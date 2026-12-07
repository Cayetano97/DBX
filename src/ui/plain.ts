/**
 * Text that did not come from DBX (a server's error, the name of a table, a value quoted in a message) made safe to show in a
 * notification: VS Code turns `[label](target)` there into a link, and a target can be a command. A server (or whoever answers
 * in its place on a plain connection, or whoever named a table) must not be able to offer one. The text reads the same; the
 * two halves of the link are only pulled apart.
 */
export function plain(text: string): string {
  return text.replace(/\]\s*\(/g, '] (');
}
