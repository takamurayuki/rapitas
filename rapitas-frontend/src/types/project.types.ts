/**
 * project.types
 *
 * Type definitions for categories, themes, projects, and milestones.
 * Does not include task-level types; see task.types.ts for those.
 */

export type CategoryMode = 'development' | 'learning' | 'both';

export type Category = {
  id: number;
  name: string;
  description?: string | null;
  color: string;
  icon?: string | null;
  isDefault?: boolean;
  mode: CategoryMode;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
  themes?: Theme[];
  _count?: {
    themes: number;
  };
};

export type Theme = {
  id: number;
  name: string;
  description?: string | null;
  color: string;
  icon?: string | null;
  isDefault?: boolean;
  // Development project settings
  isDevelopment?: boolean;
  repositoryUrl?: string | null;
  workingDirectory?: string | null;
  defaultBranch?: string | null;
  /** JSON: {start,url,healthPath,readyTimeoutMs,checkPaths} — see rapitas-backend's runtime-config.ts. Powers live preview + runtime verification for this project. */
  runtimeConfigJson?: string | null;
  sortOrder: number;
  /** Auto-run priority across themes (-100..100, default 0); higher takes a free slot first. */
  autoRunPriority?: number;
  /** Default goal for the theme's new tasks; null means none. */
  projectId?: number | null;
  categoryId?: number | null;
  category?: Category | null;
  createdAt: string;
  updatedAt: string;
  _count?: {
    tasks: number;
  };
};

export type Project = {
  id: number;
  name: string;
  description?: string | null;
  color: string;
  icon?: string | null;
  createdAt: string;
  updatedAt: string;
  _count?: {
    tasks: number;
    milestones: number;
  };
};

export type Milestone = {
  id: number;
  name: string;
  description?: string | null;
  dueDate?: string | null;
  projectId: number;
  project?: Project;
  createdAt: string;
  updatedAt: string;
  _count?: {
    tasks: number;
  };
};
