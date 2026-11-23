/**
 * Iterate until the last page. `next_cursor` is the default cursor.
 * Supply a cursor extractor for other pagination formats.
 */
export function pages<Page extends { next_cursor: Cursor | null }, Cursor = string>(
  read: (cursor: Cursor | undefined) => Promise<Page>,
): AsyncGenerator<Page>;
export function pages<Page, Cursor = string>(
  read: (cursor: Cursor | undefined) => Promise<Page>,
  next: (page: Page) => Cursor | null | undefined,
): AsyncGenerator<Page>;
export async function* pages<Page, Cursor>(
  read: (cursor: Cursor | undefined) => Promise<Page>,
  next: (page: Page) => Cursor | null | undefined = (page) => (page as { next_cursor?: Cursor | null }).next_cursor,
): AsyncGenerator<Page> {
  let cursor: Cursor | undefined;
  do {
    const page = await read(cursor);
    yield page;
    cursor = next(page) ?? undefined;
  } while (cursor !== undefined);
}
