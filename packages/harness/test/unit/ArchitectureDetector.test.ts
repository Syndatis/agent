/**
 * Tests for Architecture Detector
 */

import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { describe, it, expect } from 'vitest';

import { detectArchitecture, getBuildCommand, getLintCommand } from '../../src/lib/architecture-detector.js';


describe('Architecture Detector', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'harness-test-arch-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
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

    it('should detect TypeScript from tsconfig.json alone, with no build system', () => {
      writeFileSync(join(tempDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: {} }));

      const result = detectArchitecture(tempDir);

      expect(result.isProject).toBe(true);
      expect(result.language).toBe('typescript');
      expect(result.buildSystem).toBeNull();
    });

    it('should prefer turbo over npm in a turbo repository', () => {
      writeFileSync(join(tempDir, 'package.json'), JSON.stringify({ name: 'mono' }));
      writeFileSync(join(tempDir, 'turbo.json'), '{}');

      const result = detectArchitecture(tempDir);

      expect(result.buildSystem).toBe('turbo');
      expect(getBuildCommand(result.buildSystem)).toBe('turbo run build');
      expect(getLintCommand(result.language, result.buildSystem)).toBe('turbo run lint');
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

    it('should detect a src-layout Python project as Python, not TypeScript', () => {
      writeFileSync(join(tempDir, 'pyproject.toml'), '[project]\nname = "pkg"');
      writeFileSync(join(tempDir, 'uv.lock'), '');
      mkdirSync(join(tempDir, 'src', 'pkg'), { recursive: true });
      mkdirSync(join(tempDir, 'tests'));

      const result = detectArchitecture(tempDir);

      expect(result.language).toBe('python');
      expect(result.buildSystem).toBe('uv');
      expect(getBuildCommand(result.buildSystem)).toBe('uv sync && uv build');
      expect(getLintCommand(result.language, result.buildSystem)).toBe('uv run ruff check .');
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

    it('should detect a CMake project with a src directory as C++', () => {
      writeFileSync(join(tempDir, 'CMakeLists.txt'), 'cmake_minimum_required(3.10)');
      mkdirSync(join(tempDir, 'src'));

      const result = detectArchitecture(tempDir);

      expect(result.language).toBe('cpp');
      expect(result.buildSystem).toBe('cmake');
      expect(getLintCommand(result.language, result.buildSystem)).toBeNull();
    });

    it('should match *.vcxproj by suffix only', () => {
      writeFileSync(join(tempDir, 'app.vcxproj'), '<Project/>');
      expect(detectArchitecture(tempDir)).toMatchObject({ language: 'cpp', buildSystem: 'vcproj' });

      rmSync(join(tempDir, 'app.vcxproj'));
      writeFileSync(join(tempDir, 'notes.vcxproj.txt'), '');
      expect(detectArchitecture(tempDir)).toMatchObject({ isProject: false, buildSystem: null });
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

  describe('Directory layouts', () => {
    it('should detect Java from src/main/java when no build file is present', () => {
      mkdirSync(join(tempDir, 'src', 'main', 'java'), { recursive: true });

      const result = detectArchitecture(tempDir);

      expect(result.language).toBe('java');
      expect(result.details.detectedBy).toEqual(['src/main/java']);
    });

    it('should not guess a language from a bare src directory', () => {
      mkdirSync(join(tempDir, 'src'));

      const result = detectArchitecture(tempDir);

      expect(result.isProject).toBe(false);
      expect(result.language).toBeNull();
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

    it('should return correct lint commands for Java', () => {
      expect(getLintCommand('java', 'gradle')).toBe('gradle checkstyleMain');
      expect(getLintCommand('java', 'maven')).toBe('mvn checkstyle:check');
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
