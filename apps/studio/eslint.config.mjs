import nextCoreWebVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";

/**
 * Studio lint: the full Next.js core-web-vitals + TypeScript rule sets, with
 * narrow, documented exceptions only. The runtime packages (`packages/*`) are
 * not linted here — they are plain CommonJS Node projects verified by their
 * own typechecks and test suites.
 */
const eslintConfig = [
  ...nextCoreWebVitals,
  ...nextTypescript,
  {
    rules: {
      // Route handlers legitimately stream logs and errors through the
      // runtime's own logger; console use in the studio surface is a bug.
      "no-console": ["error", { allow: ["warn", "error"] }],
    },
  },
  {
    ignores: [
      "node_modules/**",
      ".next/**",
      "out/**",
      "build/**",
      "dist/**",
      "next-env.d.ts",
    ],
  },
];

export default eslintConfig;
