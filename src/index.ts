export {
  createProcessRunner,
  parseEtime,
  parseNetstatListeners,
  parseNetstatPids,
  parsePipeTable,
  parsePsTable,
  parseUnixLsof,
  parseUnixLsofListeners,
  parseSsListeners,
  commandName,
  isProtectedService,
  isWslInfrastructure,
  refusalReason,
  usesNatNetworking,
  socketMatches,
  parseDockerContainers,
} from "./process.js";
export type {
  HostListener,
  ListenerRow,
  NetstatPid,
  PortProcess,
  PortState,
  ProcessRow,
  ProcessRunner,
  Protocol,
  Selection,
  TerminateOptions,
  ParentProcess,
  DockerContainer,
  DiscoveryProvider,
  ProviderCapability,
} from "./process.js";
export { checkEnvironmentCapabilities, diagnoseNamespaceBind } from "./environment.js";
export type { CapabilityEntry, CapabilityStatus, EnvironmentReport, NamespaceBindDiagnosis } from "./environment.js";
export {
  buildSupportBundle,
  inferSupervisorHint,
  inspectAllListeners,
  parseDurationMs,
  parseErrorText,
  redactPath,
  redactSecrets,
  redactText,
  watchPorts,
  writeSupportBundle,
} from "./diagnostics.js";
export type {
  ConflictTimelineGroup,
  OverviewListener,
  ParsedErrorEndpoint,
  PortOverviewResult,
  SupervisorHint,
  SupportBundle,
  WatchResult,
  WatchTransition,
} from "./diagnostics.js";
export { MESSAGES } from "./messages.js";
export { completeServices, completeProfiles, generateCompletion, CLI_SUBCOMMANDS, CLI_FLAGS } from "./completion.js";
export type { ShellKind } from "./completion.js";
export { suggestFreePort, waitForReady, runWithPort } from "./workflow.js";
export type { SuggestPortOptions, SuggestPortResult, ReadinessOptions, ReadinessResult, RunSessionResult, RunLaunchOptions } from "./workflow.js";
export {
  appendConflictHistory,
  clearConflictHistory,
  historyFilePath,
  readConflictHistory,
  summarizeConflictHistory,
} from "./history.js";
export type { ConflictHistoryEntry, ConflictHistorySummary } from "./history.js";
export { colourEnabled, paint, setColourMode } from "./style.js";
export type { Colour, ColourMode } from "./style.js";
export {
  loadConfig,
  loadConfigWithProvenance,
  lintConfig,
  migrateConfig,
  parsePackageConfig,
  parseReclaimignore,
  parseConfig,
  ConfigError,
  RESERVED_SUBCOMMANDS,
  resolveEndpointSelection,
} from "./config.js";
export type {
  ReclaimConfig,
  EndpointTarget,
  ProfileConfig,
  ServiceMetadata,
  WorktreeTargetConfig,
  ConfigProvenance,
  ConfigLintIssue,
  ConfigLintResult,
  ConfigMigrationResult,
} from "./config.js";
export { discoverProjectServices, extractComposeServices, extractPortsFromScript, extractFrameworkPorts, writeInitConfig } from "./discover-config.js";
export type { DiscoveredServiceSuggestion, InitProposal } from "./discover-config.js";
export { getWorktreeContext, parseGitWorktreeList } from "./git.js";
export type { GitWorktreeContext, WorktreeInfo } from "./git.js";
export { parseArgs } from "./args.js";
export type { CliOptions, ConfigAction } from "./args.js";
export {
  inspectPorts,
  planReclaim,
  reclaimPorts,
  sameDirectory,
  REPORT_SCHEMA_VERSION,
  ReclaimCancelledError,
  explainNextSteps,
} from "./reclaim.js";
export type {
  InspectOptions,
  PlanOptions,
  PlanPortReport,
  PlanResult,
  ReclaimOptions,
  ReclaimResult,
  PortReport,
  ReportState,
  ObservedState,
  PlanAction,
  PolicyMode,
  ReasonCode,
  ReclaimEvent,
} from "./reclaim.js";
