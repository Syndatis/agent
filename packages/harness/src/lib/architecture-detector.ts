/**
 * Architecture Detector
 *
 * Detects project language and build system from directory structure and configuration files.
 */

import { readFileSync, existsSync, readdirSync } from 'fs';
import { join } from 'path';

import type { ArchitectureReport, Language, BuildSystem } from '../types/index.js';

/**
 * Architecture detection patterns.
 */
interface LanguagePattern {
  language: Language;
  files: string[];
  directories: string[];
}

interface BuildSystemPattern {
  buildSystem: BuildSystem;
  files: string[];
  language?: Language;
}

/**
 * Language detection patterns.
 * Order matters: check specific patterns first before generic ones.
 */
const LANGUAGE_PATTERNS: LanguagePattern[] = [
  {
    language: 'typescript',
    files: ['tsconfig.json'],
    directories: ['src'],
  },
  {
    language: 'javascript',
    files: ['package.json', 'webpack.config.js', 'vite.config.js'],
    directories: ['src'],
  },
  {
    language: 'python',
    files: ['pyproject.toml', 'setup.py', 'requirements.txt', 'poetry.lock'],
    directories: ['src', 'tests'],
  },
  {
    language: 'java',
    files: ['pom.xml', 'build.gradle', 'build.gradle.kts', 'ant.xml'],
    directories: ['src/main/java', 'src/test/java'],
  },
  // C++ before C: CMakeLists.txt and Makefile are ambiguous between the
  // two languages, and cpp is the safer default for build-tool-driven
  // projects. Only fall through to bare 'c' for .c-only setups.
  {
    language: 'cpp',
    files: ['CMakeLists.txt', 'Makefile', '*.vcxproj', 'BUILD.gn'],
    directories: ['src', 'include', 'lib'],
  },
  {
    language: 'c',
    files: [],
    directories: [],
  },
];

/**
 * Build system detection patterns.
 */
const BUILD_SYSTEM_PATTERNS: BuildSystemPattern[] = [
  // JavaScript/TypeScript build systems. The more specific lockfile-
  // based detectors (pnpm, bun) must come before the generic npm
  // fallback, and they apply to typescript projects too.
  { buildSystem: 'pnpm', files: ['pnpm-lock.yaml', 'pnpm-lock.yml', 'pnpmfile.cjs'] },
  { buildSystem: 'bun', files: ['bun.lockb', 'bun.lock'] },
  { buildSystem: 'npm', files: ['package.json'] },
  { buildSystem: 'turbo', files: ['turbo.json', 'turbo.yaml'] },
  
  // Python build systems
  { buildSystem: 'uv', files: ['uv.lock', 'pyproject.toml'], language: 'python' },
  
  // C/C++ build systems
  { buildSystem: 'cmake', files: ['CMakeLists.txt', 'CMakeCache.txt'] },
  { buildSystem: 'ninja', files: ['build.ninja'] },
  { buildSystem: 'make', files: ['Makefile', 'makefile'] },
  { buildSystem: 'vcproj', files: ['*.sln', '*.vcxproj'] },
  
  // Java build systems
  { buildSystem: 'ant', files: ['build.xml', 'ant.xml'] },
  { buildSystem: 'maven', files: ['pom.xml'] },
  { buildSystem: 'gradle', files: ['build.gradle', 'build.gradle.kts', 'gradle.properties'] },
];

/**
 * Check if a file matches a pattern (supports globs).
 */
function matchesFilePattern(filePath: string, pattern: string): boolean {
  // Handle glob patterns like *.vcxproj
  if (pattern.includes('*')) {
    const globPattern = pattern.replace('*', '');
    return filePath.includes(globPattern);
  }
  return filePath === pattern;
}

/**
 * Detects architecture of a project directory.
 *
 * @param directory - Path to the directory to analyze
 * @returns Architecture report with detected language and build system
 */
export function detectArchitecture(directory: string): ArchitectureReport {
  const configFiles: string[] = [];
  let language: Language | null = null;
  let buildSystem: BuildSystem | null = null;
  const details: Record<string, unknown> = {};

  try {
    // Check if directory exists
    if (!existsSync(directory)) {
      return {
        isProject: false,
        language: null,
        buildSystem: null,
        configFiles: [],
        details: {
          error: `Directory does not exist: ${directory}`,
        },
      };
    }

    // Read directory contents
    const entries = readdirSync(directory);
    const entriesSet = new Set(entries);

    // Detect language
    for (const pattern of LANGUAGE_PATTERNS) {
      if (language !== null) {
        continue; // Already found a language
      }

      // Check for matching files
      const hasFiles = pattern.files.some((file) => {
        return entries.some((entry) => matchesFilePattern(entry, file));
      });

      // Check for matching directories
      const hasDirectories = pattern.directories.some((dir) => entriesSet.has(dir));

      if (hasFiles || hasDirectories) {
        language = pattern.language;
        details.detectedBy = pattern.files.filter(f => entries.some((entry) => matchesFilePattern(entry, f)));
        
        // Try to read package.json for more details
        if (entriesSet.has('package.json')) {
          try {
            const packageJsonPath = join(directory, 'package.json');
            const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8'));
            if (packageJson.name) {
              details.projectName = packageJson.name;
            }
            if (packageJson.scripts) {
              details.scripts = Object.keys(packageJson.scripts);
            }
          } catch {
            // Ignore JSON parse errors
          }
        }
        
        // Try to read pyproject.toml for Python
        if (entriesSet.has('pyproject.toml')) {
          try {
            const pyprojectPath = join(directory, 'pyproject.toml');
            const content = readFileSync(pyprojectPath, 'utf-8');
            if (content.includes('[project]')) {
              details.buildBackend = 'setuptools';
            } else if (content.includes('[tool.poetry]')) {
              details.buildBackend = 'poetry';
            }
          } catch {
            // Ignore read errors
          }
        }
      }
    }

    // Detect build system
    for (const pattern of BUILD_SYSTEM_PATTERNS) {
      if (buildSystem !== null) {
        continue; // Already found a build system
      }

      // Filter by language if specified
      if (pattern.language && language !== null && language !== pattern.language) {
        continue;
      }

      // Check for matching files
      const hasFiles = pattern.files.some((file) => {
        return entries.some((entry) => matchesFilePattern(entry, file));
      });

      if (hasFiles) {
        buildSystem = pattern.buildSystem;
        configFiles.push(...pattern.files.filter(f => entries.some((entry) => matchesFilePattern(entry, f))));
      }
    }

    // Collect all configuration files found
    for (const entry of entries) {
      if (entry.endsWith('.json') ||
          entry.endsWith('.yaml') ||
          entry.endsWith('.yml') ||
          entry.endsWith('.toml') ||
          entry.endsWith('.xml') ||
          entry.endsWith('.gradle') ||
          entry.endsWith('.ts') ||
          entry.endsWith('.js') ||
          entry === 'Makefile' ||
          entry === 'makefile') {
        if (!configFiles.includes(entry)) {
          configFiles.push(entry);
        }
      }
    }

    // Determine if this is a known project
    const isProject = language !== null;

    return {
      isProject,
      language,
      buildSystem,
      configFiles,
      details,
    };
  } catch (error) {
    return {
      isProject: false,
      language: null,
      buildSystem: null,
      configFiles: [],
      details: {
        error: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Get recommended build command for a detected build system.
 *
 * @param buildSystem - The detected build system
 * @returns Recommended build command or null
 */
export function getBuildCommand(buildSystem: BuildSystem | null): string | null {
  if (!buildSystem) {
    return null;
  }

  const commands: Record<BuildSystem, string> = {
    npm: 'npm run build',
    pnpm: 'pnpm run build',
    bun: 'bun run build',
    turbo: 'turbo run build',
    uv: 'uv sync && uv build',
    cmake: 'cmake --build .',
    ninja: 'ninja',
    make: 'make',
    vcproj: 'msbuild',
    ant: 'ant',
    maven: 'mvn clean install',
    gradle: 'gradle build',
    unknown: 'unknown',
  };

  return commands[buildSystem] || null;
}

/**
 * Get recommended lint command for a detected language/build system.
 *
 * @param language - The detected language
 * @param buildSystem - The detected build system
 * @returns Recommended lint command or null
 */
export function getLintCommand(language: Language | null, buildSystem: BuildSystem | null): string | null {
  if (!language) {
    return null;
  }

  // JavaScript/TypeScript
  if (language === 'javascript' || language === 'typescript') {
    if (buildSystem === 'npm') return 'npm run lint';
    if (buildSystem === 'pnpm') return 'pnpm run lint';
    if (buildSystem === 'bun') return 'bun run lint';
    return 'eslint .';
  }

  // Python
  if (language === 'python') {
    if (buildSystem === 'uv') return 'uv run ruff check .';
    return 'ruff check .';
  }

  // Java
  if (language === 'java') {
    if (buildSystem === 'gradle') return 'gradle checkstyleMain';
    if (buildSystem === 'maven') return 'mvn checkstyle:check';
    return null;
  }

  // C/C++
  if (language === 'c' || language === 'cpp') {
    return null; // No standard lint command
  }

  return null;
}
