import type {ToolSet} from 'ai';
import {createToolGroupLoader, groupsForRequest, LSP_REQUEST_PATTERN, toolGroup, type ToolGroup} from './toolGroups.js';
import {hazeTools} from './hazeTools.js';
import {createImageGenerationTool} from './tools/imageGenerationTool.js';
import {buildLspTools, createPostMutationDiagnostics} from './lspTools.js';
import {LspPool} from './lsp/pool.js';
import {buildSystemPrompt, type PromptSession} from './systemPrompt.js';
import {readSettings} from '../config/settings.js';
import {resolveWorkerRuntime, type ModelRuntimeSelection} from './client.js';
import {resolveModelSelector} from '../config/providers.js';
import {resolveExecutionProfile} from '../core/subagent/executionProfiles.js';
import {SubagentCoordinator, type CoordinatorEvent} from '../core/subagent/subagentCoordinator.js';
import {WorkspaceMutationPolicy} from '../core/subagent/workspaceMutationPolicy.js';
import {fallbackProviderCapabilities, fallbackWorkerRuntime, type WorkerRuntime} from '../core/subagent/contracts.js';
import {installedLspServers} from '../config/lspSettings.js';
import {configuredMcpServers} from '../config/mcpSettings.js';
import {loadMcpTools, type LoadedMcpTools} from './mcp.js';
import {loadSkillRegistry} from '../skills/SkillRegistry.js';
import {buildSkillTools} from '../skills/skillTools.js';
import {isSkillEnabled} from '../config/skillSettings.js';
import {createSubagentTool} from './subagentRunner.js';
import type {ContextFile} from '../config/contextFiles.js';
import {addCapabilityTools} from './capabilities.js';
import {createPostMutationGraphAdvisory} from './tools/graphAdvisory.js';
import type {PostMutationDiagnostics} from './tools/toolContext.js';
import type {PostMutationGraphAdvisory} from './tools/graphAdvisory.js';

export type ToolCategory = 'builtin' | 'lsp' | 'skill' | 'subagent' | 'mcp';

/** Model type accepted by the subagent tool; derived so this module stays decoupled. */
export type RequestModel = NonNullable<Parameters<typeof createSubagentTool>[0]['model']>;

export interface SubagentOverrides {
  profile?: string;
  workerModel?: string;
  maxConcurrency?: number;
  forceMode?: 'inspect';
}

export interface TurnExecutionScope {
  loadedToolGroups?: Set<ToolGroup>;
  coordinator: SubagentCoordinator;
  mutationPolicy: WorkspaceMutationPolicy;
}

const ALWAYS_AVAILABLE_TOOLS = new Set(['listFiles', 'readFile', 'grep', 'replaceLines', 'writeFile', 'editFile', 'shell', 'writeTasks', 'readToolOutput', 'toolUsage', 'skill']);

/** Keep the common coding path lean while preserving explicitly relevant capabilities. */
function selectToolsForRequest(tools: ToolSet, request?: string, groups: ReadonlySet<ToolGroup> = new Set()): ToolSet {
  if (request === undefined) return tools;
  const lower = request.toLowerCase();
  const includeFetch = /https?:\/\/|\b(web|online|fetch|current docs?|api docs?|library docs?|research)\b/.test(lower);
  const includeProcess = /\b(background|server|serve|daemon|watch(?:er)?|long-running|process|dev server)\b/.test(lower);
  const includeSubagent = /\b(subagents?|agents?|fleet|parallel|delegate|orchestrat\w*|multi-agent|review|audit|compare)\b/.test(lower);
  // LSP only pays off for orientation/refactor requests. The graph group is
  // always exposed: the graph is the primary navigation surface and a model
  // cannot choose a tool it never sees (grep/readFile remain available regardless).
  const includeLsp = LSP_REQUEST_PATTERN.test(lower);
  const includeGraph = true;
  const isConditionalBuiltin = (name: string) => ['fetch', 'process', 'subagent'].includes(name) || toolGroup(name) != null;
  return Object.fromEntries(Object.entries(tools).filter(([name]) =>
    ALWAYS_AVAILABLE_TOOLS.has(name)
    || (name === 'fetch' && includeFetch)
    || (name === 'process' && includeProcess)
    || (name === 'subagent' && includeSubagent)
    || (toolGroup(name) === 'lsp' && includeLsp)
    || (toolGroup(name) === 'graph' && includeGraph)
    || (toolGroup(name) != null && groups.has(toolGroup(name)!))
    // Configured MCP tools are explicit user capabilities and remain available.
    || !isConditionalBuiltin(name),
  ));
}

export interface AssembledRequestContext {
  systemPrompt: string;
  availableTools: ToolSet;
  /** Tool name -> coarse origin bucket, used by /context to group token estimates. */
  toolCategories: Map<string, ToolCategory>;
  loadedMcp?: LoadedMcpTools;
  /** Turn-scoped LSP client pool; callers close it once the turn/context is done. */
  lspPool?: LspPool;
  /** Bounded automatic diagnostics attached to successful file-mutation results. */
  postMutationDiagnostics?: PostMutationDiagnostics;
  /** Reverse-dependency graph advisory attached to successful file-mutation results. */
  postMutationGraph?: PostMutationGraphAdvisory;
  executionScope: TurnExecutionScope;
  deferredTools: ToolSet;
}

/**
 * Assemble the system prompt and full tool set (built-in + LSP + subagent +
 * skills + MCP) for a model request. This is the single source of truth shared
 * by the agent turn (streaming.ts) and the /context command, so both observe
 * identical token breakdowns. Reads fresh settings from disk so MCP/LSP changes
 * since the last turn are reflected. MCP clients are returned for the caller to
 * close (`.close()`) once it is done with the assembled context.
 */
export async function assembleRequestContext(input: {
  contextFiles: ContextFile[];
  session?: PromptSession;
  model: RequestModel;
  modelRuntime?: ModelRuntimeSelection;
  subagentOverrides?: SubagentOverrides;
  onSubagentEvent?: (event: CoordinatorEvent) => void;
  abortSignal?: AbortSignal;
  executionScope?: TurnExecutionScope;
  /** Current user request, used only to omit irrelevant heavyweight built-ins. */
  request?: string;
  /** Pre-read settings so a turn performs a single settings read (CR-024). */
  settings?: Awaited<ReturnType<typeof readSettings>>;
}): Promise<AssembledRequestContext> {
  const settings = input.settings ?? await readSettings();
  const skillRegistry = await loadSkillRegistry();
  const enabledSkills = new Map(skillRegistry.skills);
  if (skillRegistry.candidates) {
    enabledSkills.clear();
    for (const skill of skillRegistry.candidates) {
      if (isSkillEnabled(settings, skill.name, skill.source) && !enabledSkills.has(skill.name)) enabledSkills.set(skill.name, skill);
    }
  } else {
    for (const [name, skill] of enabledSkills) if (!isSkillEnabled(settings, name, skill.source)) enabledSkills.delete(name);
  }
  const installedLsp = await installedLspServers(settings);
  const hasInstalledLsp = installedLsp.length > 0;
  const workerSelector = input.subagentOverrides?.workerModel ?? settings.subagents?.workerModel;
  const nativeWorker = workerSelector ? resolveModelSelector(settings, workerSelector) : undefined;
  const usesNativeWorker = nativeWorker?.status === 'found' ? nativeWorker.provider.kind === 'haze-build' : !workerSelector && input.modelRuntime?.config.providerKind === 'haze-build';
  const profileName = input.subagentOverrides?.profile ?? settings.subagents?.defaultProfile ?? (usesNativeWorker ? 'haze-build' : undefined);
  let profile = resolveExecutionProfile(profileName, settings.subagents?.profiles, input.subagentOverrides?.maxConcurrency);
  let blockedReason = profile ? undefined : `Unknown subagent profile ${profileName}. Configure subagents.profiles or select a built-in profile.`;
  let workerRuntime: WorkerRuntime | undefined;
  if (input.modelRuntime) {
    const resolution = await resolveWorkerRuntime({active: input.modelRuntime, settings, selector: input.subagentOverrides?.workerModel ?? settings.subagents?.workerModel, cwd: input.session?.cwd});
    if (resolution.status === 'found') workerRuntime = resolution.runtime;
    else blockedReason = resolution.message;
  } else if (settings.subagents?.workerModel || input.subagentOverrides?.workerModel) {
    blockedReason = 'An explicit worker model could not be resolved for this request. Configure it via /provider and retry.';
  }
  workerRuntime ??= {
    ...fallbackWorkerRuntime(input.model, input.modelRuntime?.selector, input.modelRuntime?.config.providerName),
    capabilities: input.modelRuntime?.config.capabilities ?? fallbackProviderCapabilities(),
    ...(input.modelRuntime?.config.deployment ? {nativeMaxConcurrency: input.modelRuntime.config.deployment.activeSequences} : {}),
  };

  // The deployment manifest is authoritative for this client's native-worker
  // allowance: raise it and clients follow; a future multi-tenant server
  // lowers it and every client backs off without a release. Deployments that
  // advertise nothing stay conservative at 2.
  const nativeWorkerCap = workerRuntime.nativeMaxConcurrency ?? (usesNativeWorker ? 2 : undefined);
  if (profile && nativeWorkerCap) profile = {...profile, maxConcurrency: Math.min(profile.maxConcurrency, nativeWorkerCap)};
  const executionScope = input.executionScope ?? {
    mutationPolicy: new WorkspaceMutationPolicy(),
    coordinator: new SubagentCoordinator(profile ?? resolveExecutionProfile(undefined, undefined)!, input.onSubagentEvent),
  };
  const {coordinator, mutationPolicy} = executionScope;

  const toolCategories = new Map<string, ToolCategory>();
  const availableTools: ToolSet = {};

  const lspPool = hasInstalledLsp ? new LspPool() : undefined;
  addCapabilityTools({availableTools, toolCategories, loaded: {category: 'builtin', tools: {...hazeTools, generateImage: createImageGenerationTool(settings, input.modelRuntime?.selector)}}});
  if (hasInstalledLsp) addCapabilityTools({availableTools, toolCategories, loaded: {category: 'lsp', tools: buildLspTools(lspPool)}});
  addCapabilityTools({availableTools, toolCategories, loaded: {category: 'subagent', tools: {subagent: createSubagentTool({runtime: workerRuntime, profile: profile ?? undefined, coordinator, mutationPolicy, blockedReason, forceMode: input.subagentOverrides?.forceMode, session: input.session})}}});
  addCapabilityTools({availableTools, toolCategories, loaded: {category: 'skill', tools: buildSkillTools({skills: enabledSkills, errors: skillRegistry.errors ?? []})}});

  const mcpServers = configuredMcpServers(settings).filter(server => server.enabled !== false);
  const loadedMcp = mcpServers.length > 0
    ? await loadMcpTools(mcpServers, new Set(Object.keys(availableTools)), ...(input.abortSignal ? [input.abortSignal] : []))
    : undefined;
  if (loadedMcp && Object.keys(loadedMcp.tools).length > 0) {
    addCapabilityTools({availableTools, toolCategories, loaded: {category: 'mcp', tools: loadedMcp.tools}, skipCollisions: true});
  }

  const deferredTools = {...availableTools};
  const loadedGroups = executionScope.loadedToolGroups ??= new Set<ToolGroup>();
  if (input.request !== undefined) for (const group of groupsForRequest(input.request)) loadedGroups.add(group);
  const selectedTools = selectToolsForRequest(availableTools, input.request, loadedGroups);
  if (input.request !== undefined) {
    selectedTools.loadToolGroup = createToolGroupLoader(deferredTools, loadedGroups);
    toolCategories.set('loadToolGroup', 'builtin');
    availableTools.loadToolGroup = selectedTools.loadToolGroup;
  }
  for (const name of Object.keys(availableTools)) {
    if (!(name in selectedTools)) {
      delete availableTools[name];
      toolCategories.delete(name);
    }
  }

  const mcpAvailable = Boolean(loadedMcp && Object.keys(loadedMcp.tools).length > 0);
  const skillErrors = (skillRegistry.errors ?? []).map(error => `${error.source ? `${error.source}/` : ''}${error.directory}: ${error.message}`);
  const model = input.modelRuntime?.config ? {provider: input.modelRuntime.config.providerName, name: input.modelRuntime.config.modelName} : undefined;
  const systemPrompt = `${buildSystemPrompt(input.contextFiles, input.session, {lspAvailable: hasInstalledLsp && 'lspWorkspaceSymbols' in availableTools, mcpAvailable, model, availableTools: new Set(Object.keys(availableTools))})}${skillErrors.length ? `\n\n<skill-load-errors>\nInvalid skills were isolated:\n${skillErrors.map(error => `- ${error}`).join('\n')}\n</skill-load-errors>` : ''}`;

  return {
    systemPrompt, availableTools, deferredTools, toolCategories, loadedMcp, lspPool, executionScope,
    ...(lspPool ? {postMutationDiagnostics: createPostMutationDiagnostics(installedLsp, lspPool)} : {}),
    postMutationGraph: createPostMutationGraphAdvisory(),
  };
}
