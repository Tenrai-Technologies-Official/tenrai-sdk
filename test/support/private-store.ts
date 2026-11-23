/** Object-local ownership for object-local test data; this is not a persistent-store lock implementation. */
export function memorySendsLease(): () => Promise<{ release(): void }> {
  let owned = false;
  return async () => {
    if (owned) throw new Error("the account journal is already owned");
    owned = true;
    let released = false;
    return { release() { if (!released) { released = true; owned = false; } } };
  };
}
