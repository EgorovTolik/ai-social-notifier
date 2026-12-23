// src/core/label.ts — общий лимит label кнопок клавиатуры (R16#4).
// VK keyboard action=text принимает label ≤ KEYBOARD_LABEL_MAX символов; длиннее — обрезка.
// Адаптер vk.ts обрезает label при построении клавиатуры, а tools/daemon хранят в Ask
// Registry УЖЕ обрезанные labels — иначе label-матч (registry-оригинал vs клавиатура-обрезок)
// ломался бы на label'ах > капа. Константа/хелпер живёт в core, чтобы обе стороны
// использовали один и тот же кап.

/** Максимальная длина label кнопки VK keyboard (живая спецификация VK, results-22 §2). */
export const KEYBOARD_LABEL_MAX = 40;

/** Обрезать label до KEYBOARD_LABEL_MAX (idempotent: короткий label возвращается как есть). */
export function truncateLabel(label: string): string {
  return label.length > KEYBOARD_LABEL_MAX ? label.slice(0, KEYBOARD_LABEL_MAX) : label;
}