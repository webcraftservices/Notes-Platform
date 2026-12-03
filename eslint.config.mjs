import nextCoreWebVitals from "eslint-config-next/core-web-vitals";

const eslintConfig = [
  ...nextCoreWebVitals,
  {
    ignores: [
      ".next/**",
      "dist/**",
      "node_modules/**",
      "artifacts/**",
    ],
  },
  {
    // Playwright fixture callbacks are named `use`, which triggers rules-of-hooks false positives
    files: ["e2e/**/*.ts", "e2e/**/*.tsx"],
    rules: {
      "react-hooks/rules-of-hooks": "off",
    },
  },
  {
    // Surface new React Compiler lint rules from eslint-plugin-react-hooks@7 as warnings
    // while React Compiler is not enabled, avoiding unrelated component rewrites.
    rules: {
      "react-hooks/set-state-in-effect": "warn",
      "react-hooks/static-components": "warn",
      "react-hooks/refs": "warn",
      "react-hooks/purity": "warn",
      "react-hooks/immutability": "warn",
      "react-hooks/globals": "warn",
    },
  },
];

export default eslintConfig;
