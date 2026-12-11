import type { App, Component, PluginManifest } from 'obsidian';
import type { AppDeps } from '../../app';
import type { QaSplitLog } from '../../app/qaSplitLog';
import type { R2PSettings } from '../../types';
import type { R2PActions } from '../actions';
import type { RunController } from '../RunController';
import type { SummaryRedoScheduler } from '../SummaryRedoScheduler';
import type { AssistantStore } from '../logic/assistantStore';
import type { FlowStore } from '../logic/flowStore';
import type { UndoStore } from '../logic/undoStore';
import type { WidthClass } from '../logic/layout';
import type { Route } from '../logic/route';
import type { MeetingIndex } from './MeetingIndex';

/** Implemented by R2PPlugin (main.ts). */
export interface ViewHost {
  app: App;
  manifest: PluginManifest;
  settings: R2PSettings;
  actions: R2PActions;
  index: MeetingIndex;
  /** Plugin-level processing run (one at a time); modals and the view only show it. */
  runner: RunController;
  /** Drafts, running advice/ask requests and advice under review, per meeting (outlives the view). */
  flows: FlowStore;
  /** "말로 시키기" conversations and proposals (outlive the modal). */
  assistant: AssistantStore;
  /** The last undoable edit (term fix, glossary edit, backfill). */
  undo: UndoStore;
  /** Hidden local event log of split suggestions and manual block edits (failure-tolerant, no UI). */
  qaLog: QaSplitLog;
  /** Automatic re-summary after speakers were named (state shows in the summary-tab banner). */
  redo: SummaryRedoScheduler;
  readonly pluginDir: string;
  buildDeps(): AppDeps;
  openView(route?: Route): Promise<void>;
}

export interface ScreenContext {
  host: ViewHost;
  /** push = new history entry (native back works); replace = update the route in place (tabs, filters). */
  navigate(route: Route, mode?: 'push' | 'replace'): void;
  /** Parent route: meeting/project -> home with the last home filter. */
  up(): void;
  width(): WidthClass;
  /** Child component of the view, recreated per screen; owns MarkdownRenderer output and listeners. */
  component: Component;
  /** The scroll container (contentEl of the view). */
  scrollEl: HTMLElement;
  /** Emptied per screen; the screen renders its header and body into it. */
  root: HTMLElement;
}

export interface Screen {
  render(): Promise<void>;
  /** Called (debounced 400 ms) with vault paths that changed, were deleted or renamed (old -> new). */
  onFilesChanged?(changed: Set<string>, deleted: Set<string>, renamed: Map<string, string>): void;
  /** The width class changed (layout switch without data reload). */
  onWidthChanged?(w: WidthClass): void;
  dispose(): void;
}
