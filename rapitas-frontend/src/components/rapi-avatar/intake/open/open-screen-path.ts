/**
 * open-screen-path
 *
 * The screen an `open` answer asks for, and the check that lets only the eight
 * listed shapes move a window.
 */

/** The router's `open` field. / 開く画面 */
export interface OpenTarget {
  screen: 'goal' | 'task' | 'notes' | 'goals' | 'calendar' | 'knowledge' | 'concerns' | 'ideas';
  path: string;
  /** The goal's or task's name, for the card. / 名前 */
  name?: string;
}

// NOTE: checked here too: the main window accepts any path starting with "/",
// which includes "//host".
const SHAPES: Record<OpenTarget['screen'], RegExp> = {
  goal: /^\/goals\/detail\?id=[1-9]\d*$/,
  task: /^\/tasks\/[1-9]\d*\?showHeader=true$/,
  notes: /^\/notes$/,
  goals: /^\/goals$/,
  calendar: /^\/calendar$/,
  knowledge: /^\/knowledge$/,
  concerns: /^\/concerns$/,
  ideas: /^\/ideas$/,
};

/**
 * @param target - What the router answered / ルーターの答え
 * @returns The target when its path is one of the listed shapes, else null / 通せる行き先
 */
export function openableTarget(target: OpenTarget | null | undefined): OpenTarget | null {
  // hasOwn: a name such as "constructor" would otherwise find a prototype member.
  return target && Object.hasOwn(SHAPES, target.screen) && SHAPES[target.screen].test(target.path)
    ? target
    : null;
}
