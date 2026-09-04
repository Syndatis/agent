/**
 * Tests for Architecture Detector
 */

import { writeFileSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { describe, it, expect } from 'vitest';

import { detectArchitecture, getBuildCommand, getLintCommand } from '../../src/lib/architecture-detector.js';


describe('Architecture Detector', () => {
  const tempDir = join(tmpdir(), 'harness-test-arch');
  
  beforeEach(() => {
    // Clean up and create temp directory
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore if directory doesn't exist
    }
    mkdirSync(tempDir, { recursive: true });
  });

  afterEach(() => {
    // Clean up temp directory
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  describe('JavaScript/TypeScript Detection', () => {
    it('should detect TypeScript project with package.json and tsconfig.json', () => {
      writeFileSync(join(tempDir, 'package.json'), JSON.stringify({ name: 'test-project' }));
      writeFileSync(join(tempDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: {} }));

      const result = detectArchitecture(tempDir);

      expect(result.isProject).toBe(true);
      expect(result.language).toBe('typescript');
      expect(result.buildSystem).toBe('npm');
      expect(result.configFiles).toContain('package.json');
      expect(result.configFiles).toContain('tsconfig.json');
      expect(result.details.projectName).toBe('test-project');
    });

    it('should detect JavaScript project with package.json', () => {
      writeFileSync(join(tempDir, 'package.json'), JSON.stringify({ name: 'js-project' }));

      const result = detectArchitecture(tempDir);

      expect(result.isProject).toBe(true);
      expect(result.language).toBe('javascript');
      expect(result.buildSystem).toBe('npm');
    });

    it('should detect pnpm project', () => {
      writeFileSync(join(tempDir, 'package.json'), JSON.stringify({ name: 'test' }));
      writeFileSync(join(tempDir, 'pnpm-lock.yaml'), '');

      const result = detectArchitecture(tempDir);

      expect(result.isProject).toBe(true);
      expect(result.buildSystem).toBe('pnpm');
    });

    it('should detect bun project', () => {
      writeFileSync(join(tempDir, 'package.json'), JSON.stringify({ name: 'test' }));
      writeFileSync(join(tempDir, 'bun.lockb'), '');

      const result = detectArchitecture(tempDir);

      expect(result.isProject).toBe(true);
      expect(result.buildSystem).toBe('bun');
    });
  });

  describe('Python Detection', () => {
    it('should detect Python project with pyproject.toml', () => {
      writeFileSync(join(tempDir, 'pyproject.toml'), '[project]\nname = "test"');

      const result = detectArchitecture(tempDir);

      expect(result.isProject).toBe(true);
      expect(result.language).toBe('python');
      expect(result.buildSystem).toBe('uv');
    });

    it('should detect Python project with setup.py', () => {
      writeFileSync(join(tempDir, 'setup.py'), 'from setuptools import setup\nsetup()');

      const result = detectArchitecture(tempDir);

      expect(result.isProject).toBe(true);
      expect(result.language).toBe('python');
    });

    it('should detect Python project with requirements.txt', () => {
      writeFileSync(join(tempDir, 'requirements.txt'), 'numpy==1.21.0');

      const result = detectArchitecture(tempDir);

      expect(result.isProject).toBe(true);
      expect(result.language).toBe('python');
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

    it('should detect Makefile project', () => {
      writeFileSync(join(tempDir, 'Makefile'), 'all:\n\techo "Building"');

      const result = detectArchitecture(tempDir);

      expect(result.isProject).toBe(true);
      expect(result.buildSystem).toBe('make');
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

    it('should detect Gradle project', () => {
      writeFileSync(join(tempDir, 'build.gradle'), 'plugins {}');

      const result = detectArchitecture(tempDir);

      expect(result.isProject).toBe(true);
      expect(result.language).toBe('java');
      expect(result.buildSystem).toBe('gradle');
    });
  });

  describe('Non-existent directory', () => {
    it('should return false for non-existent directory', () => {
      const result = detectArchitecture('/non/existent/path');

      expect(result.isProject).toBe(false);
      expect(result.language).toBe(null);
      expect(result.buildSystem).toBe(null);
      expect(result.details.error).toBeDefined();
    });
  });

  describe('getBuildCommand', () => {
    it('should return correct build commands', () => {
      expect(getBuildCommand('npm')).toBe('npm run build');
      expect(getBuildCommand('pnpm')).toBe('pnpm run build');
      expect(getBuildCommand('cmake')).toBe('cmake --build .');
      expect(getBuildCommand('make')).toBe('make');
      expect(getBuildCommand('maven')).toBe('mvn clean install');
      expect(getBuildCommand(null)).toBe(null);
    });
  });

  describe('getLintCommand', () => {
    it('should return correct lint commands for JavaScript/TypeScript', () => {
      expect(getLintCommand('typescript', 'npm')).toBe('npm run lint');
      expect(getLintCommand('javascript', 'pnpm')).toBe('pnpm run lint');
      expect(getLintCommand('typescript', null)).toBe('eslint .');
    });

    it('should return correct lint commands for Python', () => {
      expect(getLintCommand('python', 'uv')).toBe('uv run ruff check .');
      expect(getLintCommand('python', null)).toBe('ruff check .');
    });

    it('should return null for unsupported languages', () => {
      expect(getLintCommand('c', null)).toBe(null);
      expect(getLintCommand('cpp', null)).toBe(null);
      expect(getLintCommand(null, null)).toBe(null);
    });
  });
});
