const fs = require('node:fs');
const path = require('node:path');

const ts = require('@typescript-eslint/eslint-plugin');
const tsParser = require('@typescript-eslint/parser');
const importPlugin = require('eslint-plugin-import-x');
const reactHooks = require('eslint-plugin-react-hooks');
const globals = require('globals');

// typescript-eslint builds a program for each listed project until one holds
// the file, so a package's lint names its own test config first: in glob order
// the server's tests built six other packages' programs and exceeded a 2 GB heap.
const ALL_TEST_PROJECTS = ["./packages/*/tsconfig.test.json", "./packages/vscode-extension/tsconfig.json"];
function testProjects() {
  const pkg = path.relative(path.join(__dirname, 'packages'), process.cwd()).split(path.sep)[0];
  if (!pkg || pkg.startsWith('..')) return ALL_TEST_PROJECTS;
  const own = ['tsconfig.test.json', 'tsconfig.json']
    .map(name => `./packages/${pkg}/${name}`)
    .find(file => fs.existsSync(path.join(__dirname, file)));
  return own ? [own, ...ALL_TEST_PROJECTS] : ALL_TEST_PROJECTS;
}

// Base configuration for all TypeScript files
const baseConfig = {
  files: ["**/*.ts", "**/*.tsx", "**/*.js", "**/*.jsx", "**/*.cjs"],
  languageOptions: {
    ecmaVersion: 2022,
    sourceType: "module",
    globals: {
      ...globals.browser,
      ...globals.node,
      ...globals.es2021,
      "NodeJS": "readonly",
      "Electron": "readonly",
      "React": "readonly",
      "MAIN_WINDOW_VITE_DEV_SERVER_URL": "readonly",
      "MAIN_WINDOW_VITE_NAME": "readonly"
    },
    parser: tsParser,
    parserOptions: {
      // Use projectService for better support of project references
      projectService: {
        allowDefaultProject: ["*.config.js", "*.config.cjs", "*.config.ts"],
        defaultProject: "./tsconfig.json"
      },
      projectFolderIgnoreList: ["**/node_modules/**", "**/dist/**"],
      sourceType: "module"
    }
  },
  plugins: {
    '@typescript-eslint': ts,
    'import-x': importPlugin
  },
  rules: {
    ...ts.configs.recommended.rules,
    ...importPlugin.configs.recommended.rules,
    "import-x/no-unresolved": "off",
    "@typescript-eslint/no-unnecessary-condition": "off",
    "@typescript-eslint/no-explicit-any": "off",
    // Add some monorepo-friendly rules
    "@typescript-eslint/no-unused-vars": ["error", {
      "argsIgnorePattern": "^_",
      "varsIgnorePattern": "^_"
    }],
    "import-x/order": ["error", {
      "groups": ["builtin", "external", "internal", "parent", "sibling", "index"],
      "newlines-between": "always",
      "alphabetize": { "order": "asc", "caseInsensitive": true }
    }]
  },
  settings: {
    'import-x/resolver': {
      typescript: {
        alwaysTryTypes: true,
        project: [
          "./tsconfig.json",
          "./packages/*/tsconfig.json"
        ],
        noWarnOnMultipleProjects: true,
      },
      node: {
        extensions: [".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs"]
      }
    }
  }
};

// Configuration for test files
const testConfig = {
  files: [
    "**/*.test.ts",
    "**/*.test.tsx",
    "**/*.spec.ts",
    "**/*.spec.tsx",
    "**/test/**/*.ts",
    "**/test/**/*.tsx",
  ],
  languageOptions: {
    globals: {
      ...globals.vitest,
      ...globals.jest
    },
    // Test sources intentionally live outside each package's emitting
    // tsconfig. Point typed linting at the dedicated no-emit configs instead
    // of asking projectService to pretend the files belong to production.
    parserOptions: {
      projectService: false,
      project: testProjects(),
      tsconfigRootDir: __dirname,
    },
  },
  rules: {
    "@typescript-eslint/no-explicit-any": "off",
    "@typescript-eslint/no-non-null-assertion": "off"
  }
};

// Configuration for Node.js specific files
const nodeConfig = {
  files: ["packages/server/**/*.{ts,js}", "packages/syndatis/**/*.{ts,js}"],
  languageOptions: {
    globals: {
      ...globals.node
    }
  },
  rules: {
    // Node.js specific rules can be added here
    "no-console": "off"
  }
};

// React Hooks linting for the desktop (React renderer) package. Registers
// eslint-plugin-react-hooks so `react-hooks/*` rules (and the inline
// disable comments that reference them) resolve instead of erroring with
// "rule not found". exhaustive-deps is a warning (advisory), rules-of-hooks
// an error (it catches real bugs).
const reactHooksConfig = {
  files: ["**/*.tsx"],
  plugins: {
    'react-hooks': reactHooks
  },
  rules: {
    'react-hooks/rules-of-hooks': 'error',
    'react-hooks/exhaustive-deps': 'warn'
  }
};

// Configuration for config files
const configConfig = {
  files: ["*.config.{ts,js,cjs,mjs}", "packages/*/vite*.config.{ts,js}", "packages/*/forge.config.{ts,js,cjs}"],
  languageOptions: {
    globals: {
      ...globals.node
    }
  },
  rules: {
    "@typescript-eslint/no-var-requires": "off",
    "no-console": "off",
    "import-x/no-default-export": "off"
  }
};

module.exports = [
  {
    ignores: [
      ".vite/**",
      "dist/**",
      "packages/*/dist/**",
      "packages/*/.vite/**",
      "packages/*/scripts/**",
      "*.config.cjs",
      "*.config.js",
      "*.config.ts",
      "node_modules/**",
      "packages/*/node_modules/**"
    ]
  },
  baseConfig,
  testConfig,
  nodeConfig,
  configConfig,
  reactHooksConfig
];
