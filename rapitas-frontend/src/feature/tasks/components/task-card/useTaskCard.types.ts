/**
 * useTaskCard.types
 *
 * Type definitions returned by the useTaskCard hook.
 * Contains no runtime code; the hook logic lives in useTaskCard.ts.
 */
import type { Task } from '@/types';
import type { getStatusDisplay } from '@/feature/tasks/config/StatusConfig';
import type { useProgressColors } from '../completion/TaskCompletionAnimation';

/**
 * CSS class bundle derived from the current agent execution status.
 */
export interface ExecutionClasses {
  borderColor: 'blue' | 'amber';
  badgeClass: string;
  dotClass: string;
  label: string;
}

/**
 * Amber styling config used when a task is waiting for user input.
 */
export interface WaitingAmberConfig {
  color: string;
  bgColor: string;
  borderColor: string;
  label: string;
}

/**
 * All values and handlers returned by useTaskCard.
 */
export interface TaskCardHook {
  cardRef: React.RefObject<HTMLDivElement | null>;
  contextMenuRef: React.RefObject<HTMLDivElement | null>;
  showContextMenu: boolean;
  contextMenuPosition: { x: number; y: number };
  setContextMenuPosition: React.Dispatch<React.SetStateAction<{ x: number; y: number }>>;
  setShowContextMenu: React.Dispatch<React.SetStateAction<boolean>>;
  expandedSubtasks: boolean;
  setExpandedSubtasks: React.Dispatch<React.SetStateAction<boolean>>;
  localSubtasks: Task[];
  handleSubtaskStatusChange: (subtaskId: number, newStatus: string) => void;
  currentStatus: ReturnType<typeof getStatusDisplay>;
  executionStatus: string | null;
  /** Live-ticking "M:SS" elapsed time since the agent started, or null when not running. */
  executionElapsed: string | null;
  executionClasses: ExecutionClasses | null;
  isWaitingForInput: boolean;
  waitingAmberConfig: WaitingAmberConfig;
  cardBorderColor: string;
  /** Card surface classes: amber while waiting for the user, else the status colour. */
  cardBgColor: string;
  sweepColors: ReturnType<typeof useProgressColors>;
  handleMouseEnter: () => Promise<void>;
  duplicateTask: () => Promise<void>;
  deleteTask: () => Promise<void>;
}
