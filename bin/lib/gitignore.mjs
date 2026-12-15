export function withGitignoreEntry(current, entry) {
  if (current.split(/\r?\n/).includes(entry)) return current;
  const contents = current.trimEnd();
  return contents ? `${contents}\n${entry}\n` : `${entry}\n`;
}
