export function withGitignoreEntry(current, entry, { append = false } = {}) {
  const lastLiteral = current.split(/\r?\n/).findLast((line) => [entry, `!${entry}`, `!/${entry}`].includes(line));
  if (!append && lastLiteral === entry) return current;
  const eol = current.includes('\r\n') ? '\r\n' : '\n';
  if (!current) return `${entry}${eol}`;
  const separator = current.endsWith('\n') ? '' : eol;
  return `${current}${separator}${entry}${eol}`;
}
