import { defineConfig } from "vitest/config";

// Testy zabezpieczeń backendu: `npm test`. Działają w pamięci — nie łączą się z żadną bazą Convex.
export default defineConfig({
  test: { include: ["convex/**/*.test.ts"], environment: "node", testTimeout: 30_000 },
});
