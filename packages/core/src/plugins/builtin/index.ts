import type { NativePluginFactory } from '../types.js';

import { createAdhocWorkflowPlugin } from './adhoc-workflow/index.js';
import { createArtifactsPlugin } from './artifacts/index.js';
import { createCodeStructurePlugin } from './code-structure/index.js';
import { createDeliverablesPlugin } from './deliverables/index.js';
import { createDiskCleanupPlugin } from './disk-cleanup/index.js';
import { createFileSystemPlugin } from './file-system/index.js';
import { createGitReadPlugin } from './git-read/index.js';
import { createHardwareQueuePlugin } from './hardware-queue/index.js';
import { createJobsPlugin } from './jobs/index.js';
import { createKnowledgeBasePlugin } from './knowledge-base/index.js';
import { createMeshPlugin } from './mesh/index.js';
import { createProjectNotesPlugin } from './project-notes/index.js';
import { createRulesPlugin } from './rules/index.js';
import { createSessionMessagingPlugin } from './session-messaging/index.js';
import { createShellExecPlugin } from './shell-exec/index.js';
import { createSubagentsPlugin } from './subagents/index.js';
import { createTaskListPlugin } from './task-list/index.js';
import { createTodoPlugin } from './todo/index.js';
import { createWebAccessPlugin } from './web-access/index.js';

export const BUILTIN_PLUGIN_FACTORIES: NativePluginFactory[] = [
  createWebAccessPlugin,
  createFileSystemPlugin,
  createGitReadPlugin,
  createShellExecPlugin,
  createCodeStructurePlugin,
  createProjectNotesPlugin,
  createTaskListPlugin,
  createTodoPlugin,
  createSubagentsPlugin,
  createKnowledgeBasePlugin,
  createHardwareQueuePlugin,
  createAdhocWorkflowPlugin,
  createRulesPlugin,
  createDeliverablesPlugin,
  createArtifactsPlugin,
  createDiskCleanupPlugin,
  createSessionMessagingPlugin,
  createJobsPlugin,
  createMeshPlugin,
];
