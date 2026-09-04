/**
 * Simple test to verify architecture detector works
 */

import { writeFileSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { detectArchitecture, getBuildCommand, getLintCommand } from '../../src/lib/architecture-detector.js';


describe('Architecture Detector - Smoke Test', () => {
  const tempDir = join(tmpdir(), 'harness-smoke-test');

  // Use beforeEach so each language-specific test gets a clean directory;
  // the old beforeAll reused the same dir and leaked detection state
  // (e.g. leftover tsconfig.json from the first test would make every
  // subsequent test detect 'typescript').
  beforeEach(() => {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch { /* ignore */ }
    mkdirSync(tempDir, { recursive: true });
  });

  afterAll(() => {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch { /* ignore */ }
  });

  describe('TypeScript Detection', () => {
    it('should detect TypeScript project', () => {
      writeFileSync(join(tempDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: {} }));

      const result = detectArchitecture(tempDir);
      expect(result.isProject).toBe(true);
      expect(result.language).toBe('typescript');
      expect(result.buildSystem).toBeNull();
    });

    it('should detect npm build system', () => {
      writeFileSync(join(tempDir, 'package.json'), JSON.stringify({ 
        name: 'test-ts',
        scripts: { build: 'tsc' }
      }));

      const result = detectArchitecture(tempDir);
      expect(result.isProject).toBe(true);
      expect(result.buildSystem).toBe('npm');
    });
  });

  describe('Python Detection', () => {
    it('should detect Python project with pyproject.toml', () => {
      writeFileSync(join(tempDir, 'pyproject.toml'), '[project]\nname = "test-py"');

      const result = detectArchitecture(tempDir);
      expect(result.isProject).toBe(true);
      expect(result.language).toBe('python');
      expect(result.buildSystem).toBe('uv');
    });
  });

  describe('C/C++ Detection', () => {
    it('should detect CMake project', () => {
      writeFileSync(join(tempDir, 'CMakeLists.txt'), 'cmake_minimum_required(3.10)');

      const result = detectArchitecture(tempDir);
      expect(result.isProject).toBe(true);
      expect(result.language).toBe('cpp');
      expect(result.buildSystem).toBe('cmake');
    });
  });

  describe('Java Detection', () => {
    it('should detect Maven project', () => {
      writeFileSync(join(tempDir, 'pom.xml'), '<project></project>');

      const result = detectArchitecture(tempDir);
      expect(result.isProject).toBe(true);
      expect(result.language).toBe('java');
      expect(result.buildSystem).toBe('maven');
    });
  });

  describe('Build Command Recommendations', () => {
    it('should return correct build commands', () => {
      expect(getBuildCommand('npm')).toBe('npm run build');
      expect(getBuildCommand('pnpm')).toBe('pnpm run build');
      expect(getBuildCommand('cmake')).toBe('cmake --build .');
      expect(getBuildCommand('maven')).toBe('mvn clean install');
      expect(getBuildCommand(null)).toBeNull();
    });
  });

  describe('Lint Command Recommendations', () => {
    it('should return correct lint commands', () => {
      expect(getLintCommand('typescript', 'npm')).toBe('npm run lint');
      expect(getLintCommand('python', 'uv')).toBe('uv run ruff check .');
      expect(getLintCommand('java', 'gradle')).toBe('gradle checkstyleMain');
      expect(getLintCommand('c', null)).toBeNull();
      expect(getLintCommand(null, null)).toBeNull();
    });
  });
});
