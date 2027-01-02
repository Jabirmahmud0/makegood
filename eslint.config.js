import js from "@eslint/js";
import eslintConfigPrettier from "eslint-config-prettier";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/.next/**",
      "**/next-env.d.ts",
      "**/coverage/**",
      "**/node_modules/**",
      "playwright-report/**",
      "test-results/**",
    ],
  },
  js.configs.recommended,
  {
    files: ["**/*.ts", "**/*.tsx"],
    extends: [...tseslint.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "inline-type-imports" },
      ],
    },
  },
  {
    // Enforce AGENTS.md Rule 2: packages/core contains pure, deterministic functions only.
    files: ["packages/core/src/**/*.ts"],
    rules: {
      "no-restricted-globals": [
        "error",
        { name: "fetch", message: "packages/core must be pure (no network calls)." },
        { name: "setTimeout", message: "packages/core must be pure (no timers)." },
        { name: "setInterval", message: "packages/core must be pure (no timers)." },
      ],
      "no-restricted-properties": [
        "error",
        {
          object: "Date",
          property: "now",
          message: "Pass the current time into packages/core instead of reading the clock.",
        },
        {
          object: "Math",
          property: "random",
          message: "packages/core must be deterministic (no random calls).",
        },
        {
          object: "performance",
          property: "now",
          message: "Pass the current time into packages/core instead of reading the clock.",
        },
        {
          object: "crypto",
          property: "randomUUID",
          message: "packages/core must be deterministic (no random calls).",
        },
        {
          object: "crypto",
          property: "getRandomValues",
          message: "packages/core must be deterministic (no random calls).",
        },
      ],
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["node:*"],
              message: "packages/core must be pure (no Node built-ins).",
            },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector: "NewExpression[callee.name='Date'][arguments.length=0]",
          message:
            "Pass the current time into packages/core instead of calling new Date() without arguments.",
        },
      ],
    },
  },
  eslintConfigPrettier,
);
