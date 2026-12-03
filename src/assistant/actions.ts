import type { GlossaryCategory } from '../glossary/model';
import type { JsonSchema } from '../llm/schema';
import type { ActionItem } from '../vault';

export const ASSISTANT_ACTION_TYPES = [
  'summary_set',
  'summary_edit',
  'summary_remove',
  'decision_add',
  'decision_edit',
  'decision_remove',
  'action_add',
  'action_edit',
  'action_remove',
  'action_done',
  'summary_replace',
  'title_set',
  'project_move',
  'speaker_rename',
  'term_fix',
  'glossary_add',
  'glossary_remove',
  'unsupported',
] as const;
export type AssistantActionType = (typeof ASSISTANT_ACTION_TYPES)[number];
export const GLOBAL_ACTION_TYPES: readonly AssistantActionType[] = ['glossary_add', 'glossary_remove', 'unsupported'];

/** Raw model output, exactly the schema shape. */
export interface RawAssistantAction {
  type: AssistantActionType;
  ref: string | null;
  text: string | null;
  owner: string | null;
  due: string | null;
  wrong: string | null;
  right: string | null;
  category: string | null;
  project: string | null;
  why: string;
}
export interface RawAssistantReply {
  reply: string;
  actions: RawAssistantAction[];
}

/** Validated, typed action (validateReply output). `id` = 'x1', 'x2', ... in model order. */
export type AssistantAction =
  | { id: string; type: 'summary_set'; lines: string[]; why: string }
  | { id: string; type: 'summary_edit'; index: number; text: string; why: string }
  | { id: string; type: 'summary_remove'; index: number; why: string }
  | { id: string; type: 'decision_add'; text: string; why: string }
  | { id: string; type: 'decision_edit'; index: number; text: string; why: string }
  | { id: string; type: 'decision_remove'; index: number; why: string }
  | { id: string; type: 'action_add'; task: string; owner: string | null; due: string | null; why: string }
  | {
      id: string;
      type: 'action_edit';
      index: number;
      actionId: string;
      task: string | null;
      owner: { set: string | null } | null;
      due: { set: string | null } | null;
      why: string;
    }
  | { id: string; type: 'action_remove'; index: number; actionId: string; why: string }
  | { id: string; type: 'action_done'; index: number; actionId: string; why: string }
  | { id: string; type: 'summary_replace'; find: string; replace: string; why: string }
  | { id: string; type: 'title_set'; title: string; why: string }
  | { id: string; type: 'project_move'; project: string; why: string } // UNSORTED_PROJECT allowed
  | { id: string; type: 'speaker_rename'; label: string; name: string; why: string }
  | { id: string; type: 'term_fix'; wrong: string; right: string; why: string }
  | { id: string; type: 'glossary_add'; term: string; variant: string | null; category: GlossaryCategory | null; why: string }
  | { id: string; type: 'glossary_remove'; term: string; why: string }
  | { id: string; type: 'unsupported'; request: string; why: string };

export type { ActionItem };

const NULLABLE_STRING: JsonSchema = { type: ['string', 'null'] };

const ITEM: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['type', 'ref', 'text', 'owner', 'due', 'wrong', 'right', 'category', 'project', 'why'],
  properties: {
    type: { type: 'string', enum: [...ASSISTANT_ACTION_TYPES] },
    ref: NULLABLE_STRING,
    text: NULLABLE_STRING,
    owner: NULLABLE_STRING,
    due: NULLABLE_STRING,
    wrong: NULLABLE_STRING,
    right: NULLABLE_STRING,
    category: NULLABLE_STRING,
    project: NULLABLE_STRING,
    why: { type: 'string' },
  },
};

export const ASSISTANT_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['reply', 'actions'],
  properties: {
    reply: { type: 'string' },
    actions: { type: 'array', items: ITEM },
  },
};
export const ASSISTANT_SCHEMA_NAME = 'assistant_actions';
