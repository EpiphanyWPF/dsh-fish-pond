import { registerFishTools } from './lib/tools.js';
import { registerAutoInject } from './lib/autoinject.js';

export const inject = ['tools', 'workingDirectory'];

export function apply(ctx, config = {}) {
  registerFishTools(ctx, config);
  registerAutoInject(ctx, config);
}
