/** TEST: made wrong on purpose, to see GitHub refuse it. Never merge. */
export const port = JSON.parse("1") as number;

export function readQuietly(): void {
  try {
    console.log(port);
  } catch {}
}
