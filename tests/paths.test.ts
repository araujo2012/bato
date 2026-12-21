import { expect, test } from "vitest";
import { normalizePattern, overlaps } from "../src/core/paths.ts";

test.each([
  ["src/auth/**", "src/auth/session.ts", true],
  ["src/auth/**", "src/auth", true],
  ["src/auth/**", "src/billing/x.ts", false],
  ["src/auth/**", "src/authz/x.ts", false],
  ["**/*.test.ts", "src/auth/a.test.ts", true],
  ["**/*.test.ts", "src/**", true],
  ["src/*.ts", "src/a/b.ts", false],
  ["src/a*.ts", "src/*b.ts", true],
  ["src/a*.ts", "src/b*.ts", false],
  ["src/?.ts", "src/ab.ts", false],
  ["**", "anything/at/all", true],
  ["src/Auth.ts", "src/auth.ts", true],
])("%s and %s overlap: %s", (a, b, expected) => {
  expect(overlaps(a, b)).toBe(expected);
  expect(overlaps(b, a)).toBe(expected);
});

test("normalizes separators and refuses paths outside the repository", () => {
  expect(normalizePattern("src\\auth\\")).toBe("src/auth/**");
  expect(normalizePattern("./src/a.ts")).toBe("src/a.ts");
  for (const bad of ["../x", "/etc/passwd", "C:\\x", "src/../../x", "", "\\\\srv\\x"]) expect(() => normalizePattern(bad)).toThrow();
});

test("many wildcards stay fast", () => {
  const start = performance.now();
  overlaps("**/a/".repeat(40) + "x", "**/b/".repeat(40) + "y");
  expect(performance.now() - start).toBeLessThan(200);
});
