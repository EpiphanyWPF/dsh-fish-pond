import { registerFishTools } from './lib/tools.js';

export const inject = ['tools', 'workingDirectory'];

export function apply(ctx, config = {}) {
  registerFishTools(ctx, config);
}
