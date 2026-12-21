import { CoreError } from "./errors.ts";

/** Repository-relative pattern with `/` separators. `**` matches any depth, `*` and `?` stay in one segment. */
export function normalizePattern(input: string): string {
  const parts = input.trim().replaceAll("\\", "/").split("/").filter((p) => p !== "" && p !== ".");
  if (/^([\\/]|[a-z]:)/i.test(input.trim()) || parts.includes("..") || parts.length === 0) {
    throw new CoreError("INVALID", `Not a path inside the repository: ${input}`);
  }
  return (/[\\/]$/.test(input.trim()) ? [...parts, "**"] : parts).join("/");
}

/** Whether some file could match both patterns. Ignores case, as macOS and Windows disks usually do. */
export function overlaps(a: string, b: string): boolean {
  return intersects(a.toLowerCase().split("/"), b.toLowerCase().split("/"), (s) => s === "**", segmentsMeet);
}

const segmentsMeet = (a: string, b: string): boolean =>
  intersects([...a], [...b], (c) => c === "*", (x, y) => x === y || x === "?" || y === "?");

/** Do two sequences with "any run" wildcards share a match? Table over suffixes, so the cost stays a * b. */
function intersects(a: string[], b: string[], isRun: (t: string) => boolean, meet: (x: string, y: string) => boolean): boolean {
  let below: boolean[] = [];
  for (let i = a.length; i >= 0; i--) {
    const row: boolean[] = new Array(b.length + 1).fill(false);
    for (let j = b.length; j >= 0; j--) {
      const x = a[i], y = b[j];
      if (x === undefined && y === undefined) row[j] = true;
      else if (x !== undefined && isRun(x)) row[j] = below[j]! || (y !== undefined && row[j + 1]!);
      else if (y !== undefined && isRun(y)) row[j] = row[j + 1]! || (x !== undefined && below[j]!);
      else row[j] = x !== undefined && y !== undefined && meet(x, y) && below[j + 1]!;
    }
    below = row;
  }
  return below[0]!;
}
