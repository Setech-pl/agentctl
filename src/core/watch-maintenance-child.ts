import { setPriority } from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { Context } from './context.ts';
import { RealRunner } from './runner.ts';
import { collectDisk, refreshDiskMeasurements, restoreDiskMeasurements } from './disk.ts';
import { configureMeasurements } from './fs-measure.ts';
import { watchIntegrationGc } from './integration-gc.ts';
import { runAutoGc } from './auto-gc.ts';
import { collectStatus, statusCollectStats } from './status.ts';
import { currentRecords, snapshotRecords } from './taskstore.ts';
import { buildMcpSnapshot } from './mcp-tools.ts';
import { syncWatchReport } from './report-detect.ts';
import { loadGlobalConfig } from './config.ts';
import { errorMessage } from './util.ts';
import { WATCH_SIZE_TIMEOUT_S, type watchMaintenance } from './watch-maintenance.ts';
import type { GlobalConfig } from './config.ts';
import { withPollCache } from './poll-cache.ts';
import { withCommandStage } from './command-stage.ts';

const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());
try { setPriority(0, 10); } catch { /* scheduling priority is best effort */ }

async function main(): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const {config, job} = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
    config: GlobalConfig; job: Parameters<typeof watchMaintenance>[1];
  };
  const ctx = new Context(new RealRunner(true), config, line => process.stderr.write(line + '\n'));
  // PERF0306: the watcher's inventory when it sent one; a scan of both stores otherwise.
  const given = job.records;
  const inventory = async () => given ? {current: given.current, archived: given.archived ?? [], all: [...given.current, ...given.archived ?? []]} : snapshotRecords(config, true);
  const current = async () => given ? {current: given.current, archived: []} : currentRecords(config, true);
  if (job.kind === 'auto-gc' || job.kind === 'integration') {
    // A queued maintenance job must not keep applying the old policy after a reload.
    const configChanged = () => {
      try {
        const fresh = loadGlobalConfig(path.dirname(config.path));
        if (job.kind === 'auto-gc' ? JSON.stringify(fresh.disk.autoGc) !== JSON.stringify(config.disk.autoGc)
          : fresh.gc.afterIntegration !== config.gc.afterIntegration) stop.abort();
      } catch { stop.abort(); }
    };
    const watcher = fs.watch(path.dirname(config.path), (_event, file) => {
      if (file === path.basename(config.path)) configChanged();
    });
    watcher.on('error', () => stop.abort());
    watcher.unref();
    configChanged();
  }
  const run = async () => {
    switch (job.kind) {
      case 'disk':
        return collectDisk(ctx, undefined, {records: (await inventory()).all, asyncPaths: true});
      case 'sizes':
        config.disk.measurementTimeoutS = Math.min(config.disk.measurementTimeoutS, WATCH_SIZE_TIMEOUT_S);
        await refreshDiskMeasurements(ctx, (await inventory()).all, config.disk.workers);
        return null;
      case 'integration':
        restoreDiskMeasurements(ctx);
        configureMeasurements(config.disk);
        await withCommandStage(120_000, stop.signal, async () => watchIntegrationGc(ctx, stop.signal, await inventory()));
        return null;
      case 'auto-gc':
        await runAutoGc(ctx, job.volumes, job.held, stop.signal, false);
        return null;
      case 'status': {
        // RETAIN0291: archived tasks are history; reading them every tick starved watch with thousands of records.
        const rows = await collectStatus(ctx, {progress: false, archived: false, verifyWatchLoss: true, watchPanes: true, records: await current(), watchClosedRows: new WeakMap()});
        const stats = statusCollectStats();
        const snapshot = job.snapshot && !stop.signal.aborted ? await buildMcpSnapshot(ctx, rows, undefined, job.snapshot.disk, job.snapshot.safeMode, stats, given?.current) : undefined;
        return {rows, stats, ...(snapshot ? {snapshot} : {})};
      }
      case 'reports': {
        const active = new Set(job.windows);
        for (const record of (await current()).current) {
          if (stop.signal.aborted) break;
          if (active.has(record.window) && !record.closed && !record.cancelled) await syncWatchReport(ctx, record);
        }
        return null;
      }
      case 'snapshot':
        return buildMcpSnapshot(ctx, job.rows, undefined, job.disk, job.safeMode, job.statusStats);
    }
  };
  return job.kind === 'status' || job.kind === 'snapshot' || job.kind === 'reports'
    ? withPollCache(path.join(config.stateDir, 'cache', `watch-${job.kind}.json`), run)
    : run();
}

try {
  const result = await main();
  process.stdout.write(JSON.stringify(result), () => process.exit(stop.signal.aborted ? 1 : 0));
} catch (error) {
  process.stderr.write(errorMessage(error) + '\n', () => process.exit(1));
}
