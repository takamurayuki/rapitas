/**
 * slot (barrel)
 *
 * Public API of the theme-slot requirement before the implementer (task 1574).
 */
export {
  resolveThemeSlot,
  isAwaitingThemeSlot,
  countAwaitingThemeSlotItems,
  type ThemeSlotState,
} from './theme-slot-policy';
export { guardSlotRequirements, noteAwaitingSlot } from './slot-gate';
export { guardEnrolledParallel } from './enrolled-parallel';
export { heldSince, type SlotGateInput, type RequiredSlot } from './slot-shared';
