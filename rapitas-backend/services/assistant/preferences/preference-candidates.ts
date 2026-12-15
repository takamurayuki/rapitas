/**
 * preference-candidates
 *
 * One pass of the preference scan: judge the materials not yet judged with the
 * local model, mark them judged, and store the resulting candidates as pending.
 * Not responsible for reading the database or for the schedule.
 */
import { createLogger } from '../../../config/logger';
import { createPreferenceCandidate, type CreatePreferenceResult } from './preference-store';
import {
  CONVERSATION_SYSTEM,
  WRITEUP_SYSTEM,
  parseCandidates,
  parsePreference,
  type LocalModel,
} from './preference-local-model';
import {
  MAX_FAILURES,
  buildMaterials,
  type Material,
  type PreferenceSources,
} from './preference-sources';

const log = createLogger('preference-candidates');

/** A candidate waiting to be stored. */
interface Pending {
  content: string;
  sourceRefs: string[];
}

/** How a pass ended. */
export type PassResult =
  | { status: 'skipped_model_unavailable' }
  | { status: 'idle' }
  | { status: 'scan_unrecorded' }
  | {
      status: 'done' | 'aborted';
      processed: number;
      failed: number;
      created: number;
      duplicate: number;
      invalid: number;
    };

/** Replaceable pieces of a pass. */
export interface PassDeps {
  model: LocalModel;
  sources: PreferenceSources;
  store?: (input: Pending) => Promise<CreatePreferenceResult>;
  now?: Date;
}

/** Candidates of one judged material; null when the output was unreadable. */
function interpret(material: Material, reply: string): Pending[] | null {
  if (material.kind === 'conversation') {
    const parsed = parseCandidates(reply);
    if (!parsed) return null;
    return parsed.flatMap((c) => {
      // A citation of a message that was not shown, or ラピ's, is no evidence.
      const ids = [...new Set(c.evidenceMessageIds)].filter((id) =>
        material.allowedMessageIds.includes(id),
      );
      return ids.length
        ? [
            {
              content: c.preference,
              sourceRefs: ids.slice(0, 10).map((id) => `rapi_chat_message:${id}`),
            },
          ]
        : [];
    });
  }
  const parsed = parsePreference(reply);
  if (!parsed) return null;
  return parsed.preference ? [{ content: parsed.preference, sourceRefs: material.refs }] : [];
}

/**
 * Run one pass.
 *
 * @param deps - Model, database side and store / モデル・DB・保存
 * @returns What happened; never throws for a model or storage problem / 結果
 */
export async function runPreferencePass(deps: PassDeps): Promise<PassResult> {
  const store = deps.store ?? createPreferenceCandidate;
  const now = deps.now ?? new Date();
  // Checked before anything is read or marked: a disabled model must leave every
  // material for the next pass.
  if (!deps.model.isAvailable()) return { status: 'skipped_model_unavailable' };

  const state = await deps.sources.readState(now);
  const materials = buildMaterials(await deps.sources.readRaw(now), state, now);
  if (!materials.length) return { status: 'idle' };

  const pending: Pending[] = [];
  const processed: string[] = [];
  const failed: string[] = [];
  let aborted = false;
  for (const material of materials) {
    let reply: string;
    try {
      reply = await deps.model.complete(
        material.kind === 'conversation' ? CONVERSATION_SYSTEM : WRITEUP_SYSTEM,
        material.prompt,
      );
    } catch (err) {
      // The model went away mid-pass: keep what is judged, retry the rest later.
      log.warn({ err }, 'local model failed; ending the pass');
      aborted = true;
      break;
    }
    const found = interpret(material, reply);
    if (found) {
      processed.push(...material.keys);
      pending.push(...found);
      continue;
    }
    failed.push(...material.keys);
    // Given up after repeated failures so one bad material cannot fill every pass.
    for (const key of material.keys) {
      if ((state.failures.get(key) ?? 0) + 1 >= MAX_FAILURES) processed.push(key);
    }
  }

  if (processed.length || failed.length) {
    // The mark is written before the candidates: a crash in between loses a
    // candidate but can never store one twice.
    if ((await deps.sources.writeScan({ processed, failed })) === null) {
      return { status: 'scan_unrecorded' };
    }
  }
  let created = 0;
  let duplicate = 0;
  let invalid = 0;
  for (const candidate of pending) {
    const result = await store(candidate);
    if (result.status === 'created') created++;
    else if (result.status === 'duplicate') duplicate++;
    else invalid++;
  }
  return {
    status: aborted ? 'aborted' : 'done',
    processed: processed.length,
    failed: failed.length,
    created,
    duplicate,
    invalid,
  };
}
