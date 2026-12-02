import { copyFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

import type { ExecutionContext } from './session-store-types.js';

/** Copies a file of one turn to the execution's artifacts, under the same name. */
export function publishTurnFile(turnDirectory: string, context: ExecutionContext, name: string): void {
  mkdirSync(context.artifactDirectory, { recursive: true });
  copyFileSync(path.join(turnDirectory, name), path.join(context.artifactDirectory, name));
}
