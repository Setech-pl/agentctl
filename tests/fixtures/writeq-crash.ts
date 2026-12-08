import fs from 'node:fs';
import path from 'node:path';
import { loadGlobalConfig } from '../../src/core/config.ts';
import { Context } from '../../src/core/context.ts';
import { journalPath } from '../../src/core/journal.ts';
import { McpWriteLoop } from '../../src/core/mcp-requests.ts';
import { DiskRunner } from '../helpers.ts';

const [configFile, point, marker] = process.argv.slice(2) as [string, string, string];
const config = loadGlobalConfig(path.dirname(configFile));
async function park(): Promise<never> {
  process.send!(point);
  return new Promise(() => {});
}

class CrashRunner extends DiskRunner {
  override async appendFile(file: string, content: string): Promise<void> {
    const finalEvent = file === journalPath(config) && content.includes('"mcp-applied"');
    if (finalEvent && point === 'event') await park();
    await super.appendFile(file, content);
    if (finalEvent && point === 'published') await park();
  }
}

const loop = new McpWriteLoop(new Context(new CrashRunner({dryRun: false}), config, () => {}), {notify: async () => {}}, async () => {
  if (point === 'claim') await park();
  fs.writeFileSync(marker, 'applied', {flag: 'wx'});
  return {text: 'applied'};
});
loop.start();
