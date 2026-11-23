// Suppress Node's experimental SQLite notice for test fixtures.
const original = process.emitWarning;
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const text = typeof warning === "string" ? warning : warning.message;
  if (!text.startsWith("SQLite is an experimental feature")) Reflect.apply(original, process, [warning, ...rest]);
}) as typeof process.emitWarning;
const sqlite = await import("node:sqlite");
process.emitWarning = original;

export const { DatabaseSync } = sqlite;
export type DatabaseSync = import("node:sqlite").DatabaseSync;
