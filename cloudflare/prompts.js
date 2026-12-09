import identity from '../prompts/identity.md';
import seedItems from '../prompts/seed_items.md';
import selectItem from '../prompts/select_item.md';
import systemPrompt from '../prompts/system_prompt.md';

const prompts = {
  'identity.md': identity,
  'seed_items.md': seedItems,
  'select_item.md': selectItem,
  'system_prompt.md': systemPrompt
};

export function loadCloudPrompt(name) {
  if (!Object.hasOwn(prompts, name)) throw new Error('Unknown model prompt.');
  return prompts[name];
}
