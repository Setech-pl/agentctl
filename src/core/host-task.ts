import { stagePerfArtifacts } from './perf-transfer.ts';
import { fetchMacBase } from './host-branches.ts';
import { fillTaskLinkTargets, projectDefaultLinkPolicy } from './links.ts';
import { parseKimiConfigText, kimiConfigProblem, configuredModel } from './providers/kimi-config.ts';
import { matrixKimiModels } from './matrix.ts';
import os from 'node:os';
import path from 'node:path';
import { resolveTaskBases } from './base-ref.ts';
import type { Context } from './context.ts';
import type { ResolvedSpec } from './spec.ts';
import { parseProjectConfigText } from './config.ts';
import { missingBaseFailure, gitErrorLine } from './git.ts';
import { buildClaudeSettings, unsupportedSessionStartHooks } from './providers/claude-events.ts';
import { parseTomlNotify, tomlArray } from './providers/codex-events.ts';
import { readTaskRecord } from './taskstore.ts';
import type { TaskRecord } from './taskstore.ts';
import { AgentctlError, fillPlaceholders } from './util.ts';
import { inferredWorktreeMount } from './worktree-volume.ts';
import { PROVIDER_HOME_ENV, withoutProviderHomes } from './safety.ts';

/** Resolve remote HOME on the host; never expand it with the dispatcher's home directory. */
export function remotePath(value: string, home: string, root = home): string {
  const expanded = value === '~' ? home : value.startsWith('~/') ? path.posix.join(home, value.slice(2)) : value;
  return path.posix.resolve(root, expanded);
}

/** Fetch-only synchronization and registered worktrees. A failed setup keeps its checkout for inspection. */
export async function prepareRemoteTask(ctx: Context, spec: ResolvedSpec, reuse = false): Promise<ResolvedSpec> {
  if (spec.review) throw new AgentctlError(`${spec.task}: remote automatic review is not supported yet; set review: false and order a separate review task`);
  const host = ctx.config.hosts[spec.host!]!;
  if (!host.providers.includes(spec.agent)) throw new AgentctlError(`host ${spec.host} has no ${spec.agent} provider`);
  const runner = ctx.hosts.forHost(spec.host!);
  const homeResult = await runner.checked('sh', ['-c', 'printf "%s" "$HOME"'], { readOnly: true, dryResult: { stdout: '/home/remote' } });
  const home = homeResult.stdout.trim();
  if (!path.posix.isAbsolute(home)) throw new AgentctlError(`host ${spec.host}: could not resolve remote HOME`);
  if (spec.agent === 'kimi' && !runner.dryRun) {
    // REMOTEENV0279: the host's Kimi home is hosts.<h>.env or the CLI default, never a Mac setting.
    const kimiHome = remotePath(host.env?.KIMI_CODE_HOME ?? '~/.kimi-code', home);
    const file = path.posix.join(kimiHome, 'config.toml');
    const source = await runner.checked('sh', ['-c', 'if [ -f "$1" ]; then cat "$1"; fi', 'agentctl-kimi', file], { readOnly: true });
    const config = parseKimiConfigText(source.stdout, file), problem = kimiConfigProblem(config);
    if (problem) throw new AgentctlError(`host ${spec.host}: ${problem}`);
    const bare = spec.model.replace(/^kimi-code\//, '');
    const known = new Set([...matrixKimiModels(), ...config.models.map(m => m.id.replace(/^kimi-code\//, ''))]);
    if (bare.includes('-highspeed') || spec.model !== 'default' && !known.has(bare)) throw new AgentctlError(`host ${spec.host}: unsupported Kimi model ${spec.model}`);
    const model = configuredModel(config, spec.model);
    if (model?.efforts.length && !model.efforts.includes(spec.effort)) throw new AgentctlError(`host ${spec.host}: Kimi ${spec.model} has no effort ${spec.effort}`);
    spec = { ...spec, env: { ...spec.env, KIMI_CODE_HOME: kimiHome, ...(model?.efforts.includes(spec.effort) ? { KIMI_MODEL_THINKING_EFFORT: spec.effort } : {}) } };
  }
  const root = remotePath(host.workDir, home);
  if (inferredWorktreeMount(root)) ctx.info(`${spec.task}: interrupted worktree lock recovery unsupported on SSH host ${spec.host}; inspect its Git metadata before retrying an interrupted checkout`);
  const dir = path.posix.join(root, '.agentctl', spec.window);
  const report = path.posix.join(root, 'reports', spec.window, `${spec.task}.md`);
  const repos: ResolvedSpec['repos'] = [];
  const created: NonNullable<ResolvedSpec['remoteCreated']> = [];
  // REMOTESTART0279: the checkout of an earlier start of the same task that never reached the agent is the task's own: a retry or a
  // replacement (another agent, the same task id) takes it over instead of refusing it as foreign.
  const previous = readTaskRecord(ctx.config, spec.window);
  const failedBefore = previous && previous.host === spec.host && !previous.deliveryStartedAt && (previous.cancelled || ['needs-attention', 'launching'].includes(previous.promptDelivery ?? '')) ? previous : undefined;
  let projectEnv: Record<string, string> = {};
  const links = [...spec.links];
  const defaults: ResolvedSpec['links'] = [];
  try {
  for (const [index, raw] of spec.repos.entries()) {
    let repo = { ...raw, path: remotePath(raw.path, home), worktree: remotePath(raw.worktree, home, root) };
    if (repo.worktree === repo.path || repo.worktree === root || !repo.worktree.startsWith(`${root}/`)) throw new AgentctlError(`${spec.task}: remote worktree must be a separate directory inside hosts.${spec.host}.work_dir (${root})`);
    const origin = await runner.exec('git', ['-C', repo.path, 'fetch', '--prune', 'origin'], {
      timeoutMs: Math.min(ctx.config.git.timeoutS * 1000, 30_000),
      env: { GIT_TERMINAL_PROMPT: '0' },
    });
    if (origin.code !== 0) ctx.info(`[${spec.host}] ${repo.name ?? repo.path}: origin unavailable; checking existing and Mac refs`);
    repo = await fetchMacBase(ctx, spec.host!, repo);
    repo = (await resolveTaskBases(ctx, { ...spec, repos: [repo] })).repos[0]!;
    const branch = repo.branch ? await runner.exec('git', ['-C', repo.path, 'show-ref', '--verify', '--quiet', `refs/heads/${repo.branch}`], { readOnly: true, dryResult: { code: 1 } }) : { code: 1 };
    if (branch.code !== 0) {
      const base = await runner.exec('git', ['-C', repo.path, 'rev-parse', '--verify', '--end-of-options', `${repo.base ?? 'HEAD'}^{commit}`], { readOnly: true });
      if (base.code !== 0) throw await missingBaseFailure(runner, repo);
    }
    const exists = await runner.exec('test', ['-e', repo.worktree], { readOnly: true, dryResult: { code: 1 } });
    if (exists.code === 0) {
      const list = await runner.checked('git', ['-C', repo.path, 'worktree', 'list', '--porcelain'], { readOnly: true });
      const head = await runner.exec('git', ['-C', repo.worktree, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { readOnly: true });
      const own = !reuse && failedBefore?.repos.some(r => r.worktree === repo.worktree);
      if (own) ctx.info(`${spec.task}: [${spec.host}] taking over the checkout ${repo.worktree} of the earlier start that never reached the agent`);
      if (!(reuse || own) || !list.stdout.split('\n').includes(`worktree ${repo.worktree}`) || (repo.branch ? head.stdout.trim() !== repo.branch : head.code === 0)) throw new AgentctlError(`${spec.task}: remote worktree ${repo.worktree} already exists or does not match the requested registered checkout; inspect it before --reuse`);
    } else {
      if (spec.reuseWorktree) throw new AgentctlError(`missing borrowed worktree ${repo.worktree}`);
      await runner.mkdir(path.posix.dirname(repo.worktree));
      const added = await runner.exec('git', ['-C', repo.path, 'worktree', 'add', ...(repo.branch ? branch.code === 0 ? [repo.worktree, repo.branch] : ['-b', repo.branch, repo.worktree, repo.base ?? 'HEAD'] : ['--detach', repo.worktree, repo.base ?? 'HEAD'])], { timeoutMs: ctx.config.git.timeoutS * 1000 });
      if (added.code !== 0) throw new AgentctlError(`host ${spec.host}: git worktree add failed for ${repo.worktree}: ${gitErrorLine(added.stderr) || `exit ${added.code}`}`, 'Fix the cause above (branch name, base ref, repo path, disk) on the host and start again.');
      created.push({ path: repo.path, worktree: repo.worktree, ...(repo.branch && branch.code !== 0 ? { branch: repo.branch } : {}) });
    }
    const file = path.posix.join(repo.worktree, '.agentctl.yaml');
    const configFile = await runner.exec('sh', ['-c', 'if [ -f "$1" ]; then cat -- "$1"; fi', 'agentctl-project', file], { readOnly: true });
    if (configFile.code !== 0) throw new AgentctlError(`host ${spec.host}: cannot read ${file}: ${configFile.stderr}`);
    if (configFile.stdout.trim()) {
      const project = parseProjectConfigText(configFile.stdout, file);
      if (!spec.readOnly && !repo.setupExplicit && project.setup) repo.setup = project.setup;
      if (!spec.readOnly && project.nodeModules) {
        if (project.nodeModules === 'clone') repo.nodeModules = 'clone';
        else delete repo.nodeModules;
      }
      if (project.closeCleanup) repo.remoteCloseCleanup = project.closeCleanup.length > 0;
      if (project.worktreeRoot) ctx.info(`${spec.task}: worktrees.root under .agentctl.yaml is unsupported on SSH host ${spec.host}; using hosts.${spec.host}.work_dir`);
      if (index === 0) {
        projectEnv = project.env ?? {};
        for (const link of (spec.readOnly || spec.inheritProjectLinks === false ? [] : project.links) ?? []) if (!links.some(l => l.from === link.from)) defaults.push(link);
      }
    }
    const fill = (s: string) => fillPlaceholders(s, { task: spec.task, cache: path.posix.join(root, 'reports') }).replaceAll('{worktree}', repo.worktree);
    repo.setup = repo.setup?.map(fill);
    repos.push(repo);
  }
  } catch (error) { await removeRemoteWorktrees(ctx, spec.host!, created); throw error; }
  const intentional = new Set<string>();
  const filledDefaults = defaults.map(link => {
    const target = fillTaskLinkTargets(link.to, ctx.config, {allowMissingClosed: true}).replace(/\{worktree:([^{}|]+)(?:\|([^{}]+))?\}/g, (_match, name: string, fallback: string | undefined) => {
      intentional.add(link.from);
      const matches = repos.filter(r => path.posix.basename(r.path) === name);
      if (matches.length > 1 || !matches.length && !fallback) throw new AgentctlError(`${spec.task}: ambiguous or missing remote repository ${name}`);
      return matches[0]?.worktree ?? fallback!;
    });
    return {...link, to: remotePath(fillPlaceholders(target, {task: spec.task, cache: path.posix.join(root, 'reports')}).replaceAll('{worktree}', repos[0]!.worktree), home, repos[0]!.worktree)};
  });
  if (repos.length) links.push(...projectDefaultLinkPolicy(filledDefaults, ctx.config, repos, repos[0]!.path, runner.now(), intentional, spec.host).links);
  await runner.mkdir(dir);
  await runner.mkdir(path.posix.dirname(report));
  const remoteCwd = spec.perf ? await stagePerfArtifacts(ctx, { ...spec, remoteDir: dir }) : undefined;
  // REMOTEENV0279: provider homes come from hosts.<h>.env or the host's project config; one set on the Mac (env:, spec) is dropped.
  const hostHomes = Object.fromEntries(PROVIDER_HOME_ENV.flatMap(key => (projectEnv[key] ?? host.env?.[key]) !== undefined ? [[key, projectEnv[key] ?? host.env![key]!]] : []));
  const dropped = PROVIDER_HOME_ENV.filter(key => spec.env[key] !== undefined && spec.env[key] !== hostHomes[key] && !(key === 'KIMI_CODE_HOME' && spec.agent === 'kimi'));
  if (dropped.length) ctx.info(`${spec.task}: ${dropped.join(', ')} of the Mac not forwarded to host ${spec.host}; set hosts.${spec.host}.env to choose a home there`);
  const specEnv = { ...withoutProviderHomes(spec.env), ...(spec.agent === 'kimi' && spec.env.KIMI_CODE_HOME ? { KIMI_CODE_HOME: spec.env.KIMI_CODE_HOME } : {}) };
  return { ...spec, repos, ...(created.length ? { remoteCreated: created } : {}), ...(remoteCwd ? { remoteCwd } : {}), env: Object.fromEntries(Object.entries({ ...host.env, ...projectEnv, ...specEnv, ...hostHomes, ...(specEnv.KIMI_CODE_HOME ? { KIMI_CODE_HOME: specEnv.KIMI_CODE_HOME } : {}) }).map(([k, v]) => [k, v === '~' || v.startsWith('~/') ? remotePath(v, home) : v])), links: links.map(l => ({ from: l.from, to: remotePath(l.to, home, repos[0]!.worktree) })), remoteReport: report, remoteDir: dir };
}

/**
 * REMOTEREPORT0279 (agentctl-698): the report path of a host task is the host's mirror path. A spec `report: ~/…` (or a prompt that names the
 * Mac path) made the agent write the report somewhere watch never looked; every mention of the Mac path in the prompt becomes the host path,
 * and the prompt says so explicitly.
 */
export function remoteReportPrompt(spec: Pick<ResolvedSpec, 'prompt' | 'report' | 'remoteReport' | 'host'>, macHome: string = os.homedir()): string {
  if (!spec.remoteReport || spec.remoteReport === spec.report) return spec.prompt;
  const forms = [spec.report, ...(spec.report.startsWith(`${macHome}/`) ? [`~/${spec.report.slice(macHome.length + 1)}`, `$HOME/${spec.report.slice(macHome.length + 1)}`] : [])];
  let prompt = spec.prompt;
  for (const form of forms) prompt = prompt.split(form).join(spec.remoteReport);
  return `This task runs on host ${spec.host}: write the report to ${spec.remoteReport} on that host; a report path in the order below means this path (agentctl mirrors the report to the Mac).\n\n${prompt}`;
}

/** REMOTEREPORT0279: where an agent on the host may have put the report besides the mirror path (`<work_dir>/reports/<TASK>/…`, `~/…` of the spec). */
export function remoteReportCandidates(record: Pick<TaskRecord, 'task' | 'report' | 'remoteReport'>, macHome: string = os.homedir()): string[] {
  if (!record.remoteReport || !record.task || !record.report) return [];
  const reports = path.posix.dirname(path.posix.dirname(record.remoteReport)), base = path.basename(record.report);
  const byTask = path.posix.join(reports, record.task);
  return [...new Set([path.posix.join(byTask, path.posix.basename(record.remoteReport)), path.posix.join(byTask, base), ...(record.report.startsWith(`${macHome}/`) ? [`~/${record.report.slice(macHome.length + 1)}`] : [])])].filter(f => f !== record.remoteReport);
}

/**
 * REMOTESTART0279 (agentctl-692): a remote start that fails before its TASK.md exists removes the worktrees (and the branches) it created on
 * the host, so a retry or a replacement with the same task id does not meet a foreign checkout. Best effort: the error of the start stays the error.
 */
export async function removeRemoteWorktrees(ctx: Context, host: string, created: NonNullable<ResolvedSpec['remoteCreated']>): Promise<void> {
  if (!created.length) return;
  try {
    const runner = ctx.hosts.forHost(host);
    for (const item of created) {
      const removed = await runner.exec('git', ['-C', item.path, 'worktree', 'remove', '--force', item.worktree], { timeoutMs: ctx.config.git.timeoutS * 1000 });
      if (removed.code === 0 && item.branch) await runner.exec('git', ['-C', item.path, 'branch', '-D', item.branch], { timeoutMs: ctx.config.git.timeoutS * 1000 });
      ctx.info(`[${host}] ${removed.code === 0 ? `removed the checkout ${item.worktree} of the failed start` : `could not remove ${item.worktree}: ${gitErrorLine(removed.stderr) || `exit ${removed.code}`}`}`);
    }
  } catch (error) { ctx.info(`[${host}] checkout cleanup after the failed start: ${error instanceof Error ? error.message : String(error)}`); }
}

/** Task-owned settings merge with the owner's settings; repeated installs overwrite only our own files. */
export async function installRemoteHooks(ctx: Context, spec: Pick<ResolvedSpec, 'host' | 'remoteDir' | 'agent' | 'task'>, record: TaskRecord): Promise<string[]> {
  const runner = ctx.hosts.forHost(spec.host!);
  const script = path.posix.join(spec.remoteDir!, 'event.cjs');
  await runner.writeFile(script, remoteHookScript(spec.remoteDir!, record.attemptId!, spec.agent));
  if (spec.agent === 'claude' || spec.agent === 'glm') {
    const file = path.posix.join(spec.remoteDir!, `${spec.agent}-settings.json`);
    await runner.writeFile(file, `${JSON.stringify(buildClaudeSettings(spec.task, ['node', script], undefined, record.attemptId, spec.agent), null, 2)}\n`);
    ctx.info(`${spec.task}: [${spec.host}] task-owned Claude hooks/settings installed idempotently in ${file} (owner account; existing user/project settings preserved)`);
    try {
      // Claude Code 2.1.332 rejects SessionStart hooks that are not command-type; agentctl does not edit the owner's file, it says where it is.
      const user = await runner.exec('sh', ['-c', 'f="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json"; if [ -f "$f" ]; then cat "$f"; fi'], { readOnly: true });
      const found = user.code === 0 && user.stdout.trim() ? unsupportedSessionStartHooks([`[${spec.host}] ~/.claude/settings.json`], () => user.stdout) : [];
      if (found.length) ctx.info(`${spec.task}: WARNING: SessionStart hooks that are not command-type in ${found.join(', ')}; Claude Code 2.1.332 rejects them at startup. The prompt is still delivered by screen readiness and confirmed by the transcript.`);
    } catch { /* a warning only */ }
    return ['--settings', file];
  }
  if (spec.agent === 'codex') {
    // Preserve an owner's notify just as local wiring does.
    const source = await runner.exec('sh', ['-c', 'f="${CODEX_HOME:-$HOME/.codex}/config.toml"; if [ -f "$f" ]; then cat "$f"; fi'], { readOnly: true });
    const forward = parseTomlNotify(source.stdout);
    const cwd = record.remoteCwd ?? record.repos[0]?.worktree;
    // Codex splits override keys on dots. Pass the project path as a key inside a TOML table value.
    const trust = cwd && ctx.config.hosts[spec.host!]?.trustWorkDir
      ? ['-c', `projects={${JSON.stringify(cwd)}={trust_level="trusted"}}`] : [];
    return [...trust, '-c', `notify=${tomlArray(['node', script, 'event', ...(forward ? ['--forward', JSON.stringify(forward)] : [])])}`];
  }
  return [];
}

/** A small remote receipt sink needs Node (already required by the supported agent CLIs), not an agentctl installation. */
export function remoteHookScript(dir: string, attempt: string, agent: string): string {
  return `const fs=require('fs'), cp=require('child_process');
const dir=${JSON.stringify(dir)}, attempt=${JSON.stringify(attempt)}, agent=${JSON.stringify(agent)};
const args=process.argv.slice(2), kind=args[args.indexOf('--kind')+1];
const write=(file,data)=>{const t=file+'.'+process.pid;fs.writeFileSync(t,JSON.stringify(data),{mode:0o600});fs.renameSync(t,file)};
let data;try{data=JSON.parse(args.at(-1).startsWith('{')?args.at(-1):fs.readFileSync(0,'utf8'))}catch{process.exit(0)};
let receipt={attempt};try{const old=JSON.parse(fs.readFileSync(dir+'/receipt.json','utf8'));if(old.attempt===attempt)receipt=old}catch{}
const at=new Date().toISOString();
const norm=s=>typeof s==='string'?s.replace(/\\r\\n?/g,'\\n').trim():'';
let delivery;try{delivery=JSON.parse(fs.readFileSync(dir+'/delivery.json','utf8'))}catch{}
if(typeof data.session_id==='string')receipt.session={id:data.session_id,file:data.transcript_path};
if(typeof data['thread-id']==='string')receipt.session={id:data['thread-id']};
const submitted=kind==='user-prompt-submit'?data.prompt:undefined;
if(delivery?.attempt===attempt && submitted!==undefined && norm(submitted)===norm(delivery.prompt))receipt.evidence={deliveryId:delivery.id,accepted:true,at};
let outcome=kind==='stop'||data.type==='agent-turn-complete'?'turn-complete':kind==='permission-request'?'needs-input':kind==='notification'&&/permission_prompt|elicitation|agent_needs_input|worker_permission_prompt/.test(data.notification_type||'')?'needs-input':kind==='stop-failure'?(/overloaded/.test(data.error||'')?'overloaded':/rate_limit|billing_error/.test(data.error||'')?'limited':'error'):null;
if(outcome)receipt.event={outcome,at,type:kind||data.type,text:String(data.message||data.last_assistant_message||data['last-assistant-message']||data.error_details||'').slice(0,200)};
write(dir+'/receipt.json',receipt);
const f=args.indexOf('--forward');if(f>=0){try{const [cmd,...argv]=JSON.parse(args[f+1]);cp.spawnSync(cmd,[...argv,JSON.stringify(data)],{stdio:'ignore'})}catch{}}
`;
}
