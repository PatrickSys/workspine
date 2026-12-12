export function withGitignoreEntry(current, entry) {
  if (current.split(/\r?\n/).includes(entry)) return current;
  const eol = current.includes('\r\n') ? '\r\n' : '\n';
  if (!current) return `${entry}${eol}`;
  const separator = current.endsWith('\n') ? '' : eol;
  return `${current}${separator}${entry}${eol}`;
}
