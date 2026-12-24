import { createEffortSlider } from './effort-slider.js';

// ---------------------------------------------------------------------------
// Engine definitions — each engine keeps its own models, effort levels, modes,
// icons and copy. Switching engines never copies settings across engines.
// ---------------------------------------------------------------------------

const CLAUDE_EFFORT_IDS = ['low', 'medium', 'high', 'xhigh', 'max'];
// Regular Codex slider tiers (Persistent is controlled by its dedicated toggle below the slider).
const CODEX_SLIDER_EFFORT_IDS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
];
const CODEX_FALLBACK_EFFORT_IDS = ['low', 'medium', 'high', 'xhigh'];
const CODEX_FULL_ACCESS_MODES = new Set(['danger-full-access', 'bypass']);
const CODEX_RESTRICTED_DEFAULT_MODE = 'workspace-write';

const CLAUDE_EFFORT_LABELS = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'xhigh',
  max: 'Max',
};

// Match Codex's full reasoning effort ladder (none / minimal / low / medium / high / xhigh / max / ultra / persistent).
const CODEX_EFFORT_LABELS = {
  none: '无',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: 'Max',
  ultra: 'Ultra',
  persistent: 'Persistent',
};

const CLAUDE_EFFORTS = CLAUDE_EFFORT_IDS.map((id) => ({ id, label: CLAUDE_EFFORT_LABELS[id] }));

const CLAUDE_MODES = [
  { id: 'auto', icon: '⚡', label: 'Auto', shortLabel: 'Auto', desc: '模型分类器自动判断并放行安全操作（--permission-mode auto）' },
  { id: 'acceptEdits', icon: '✏️', label: 'Accept edits', shortLabel: 'Accept', desc: '自动批准文件编辑，命令执行仍受限（--permission-mode acceptEdits）' },
  { id: 'plan', icon: '📋', label: 'Plan', shortLabel: 'Plan', desc: '仅分析与制定方案，不执行修改类工具（--permission-mode plan）' },
  { id: 'manual', icon: '🛡️', label: 'Manual', shortLabel: 'Manual', desc: '危险操作需确认，非交互模式下会被拦截（--permission-mode manual）' },
  { id: 'dontAsk', icon: '🔒', label: "Don't Ask", shortLabel: "Don't Ask", desc: '不弹窗询问，未预先放行的操作直接拒绝（--permission-mode dontAsk）' },
  { id: 'bypassPermissions', icon: '🚀', label: 'Bypass Permissions', shortLabel: 'Bypass', desc: '跳过所有权限检查，仅限受控环境（--permission-mode bypassPermissions）' },
];

const CLAUDE_MODE_SVGS = {
  auto: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="9 1.5 3.5 9 8 9 7 14.5 12.5 7 8 7 9 1.5"/></svg>',
  acceptEdits: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M11.5 2.5l2 2L5.5 12.5H3.5v-2z"/></svg>',
  plan: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="2.5" width="10" height="11" rx="1.5"/><line x1="5.5" y1="6" x2="10.5" y2="6"/><line x1="5.5" y1="9" x2="10.5" y2="9"/></svg>',
  manual: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2l5 2v4c0 3-2 5-5 6-3-1-5-3-5-6V4l5-2z"/></svg>',
  dontAsk: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 015 0v2"/></svg>',
  bypassPermissions: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="3.5 4.5 7.5 8 3.5 11.5"/><polyline points="8.5 4.5 12.5 8 8.5 11.5"/></svg>',
};

const CODEX_MODES = [
  { id: 'workspace-write', icon: '⚡', label: 'Workspace Write', shortLabel: 'Workspace', desc: '工作区沙箱内读写与执行命令，默认断网（-s workspace-write）' },
  { id: 'approve-for-me', icon: '🛡️', label: 'Approve for me', shortLabel: 'Approve', desc: '工作区沙箱 + 自动审批代理（--approve-for-me）' },
  { id: 'read-only', icon: '📋', label: 'Read-only', shortLabel: 'Read-only', desc: '只读查看与分析代码，禁止修改文件（-s read-only）' },
  { id: 'danger-full-access', icon: '🔓', label: 'Full access', shortLabel: 'Full access', desc: '解除沙箱限制，允许访问工作区外与网络（-s danger-full-access）' },
  { id: 'bypass', icon: '🚀', label: 'Bypass Approvals & Sandbox', shortLabel: 'Bypass', desc: '跳过全部审批与沙箱，仅限受控环境（--dangerously-bypass-approvals-and-sandbox）' },
];

const CODEX_MODE_SVGS = {
  'workspace-write':
    '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="9 1.5 3.5 9 8 9 7 14.5 12.5 7 8 7 9 1.5"/></svg>',
  'approve-for-me':
    '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2l5 2v4c0 3-2 5-5 6-3-1-5-3-5-6V4l5-2z"/><polyline points="5.8 8 7.3 9.5 10.4 6.4"/></svg>',
  'read-only':
    '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="2.5" width="10" height="11" rx="1.5"/><line x1="5.5" y1="6" x2="10.5" y2="6"/><line x1="5.5" y1="9" x2="10.5" y2="9"/></svg>',
  'danger-full-access':
    '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V4.8a2.5 2.5 0 014.9-.7"/></svg>',
  bypass:
    '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="3.5 4.5 7.5 8 3.5 11.5"/><polyline points="8.5 4.5 12.5 8 8.5 11.5"/></svg>',
};

const ANTIGRAVITY_ICON_SVG =
  '<svg class="prompt-agy-icon" viewBox="16 22 148 136" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
  '<defs>' +
  '<clipPath id="agy-ico-clip"><path d="M144.248 149.062C151.748 154.688 162.998 150.938 152.685 140.625C121.748 110.625 128.31 28.125 89.8727 28.125C51.4352 28.125 57.9977 110.625 27.0602 140.625C15.8102 151.875 27.9977 154.688 35.4977 149.062C64.5602 129.375 62.6852 94.6875 89.8727 94.6875C117.06 94.6875 115.185 129.375 144.248 149.062Z"/></clipPath>' +
  '<radialGradient id="agy-ico-g" cx="56" cy="70" r="52" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#34A853"/><stop offset="60%" stop-color="#34A853" stop-opacity="0.72"/><stop offset="100%" stop-color="#34A853" stop-opacity="0"/></radialGradient>' +
  '<radialGradient id="agy-ico-y" cx="84" cy="30" r="46" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#FBBC04"/><stop offset="55%" stop-color="#F9AB00" stop-opacity="0.82"/><stop offset="100%" stop-color="#FBBC04" stop-opacity="0"/></radialGradient>' +
  '<radialGradient id="agy-ico-r" cx="118" cy="54" r="52" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#EA4335"/><stop offset="58%" stop-color="#EA4335" stop-opacity="0.82"/><stop offset="100%" stop-color="#EA4335" stop-opacity="0"/></radialGradient>' +
  '</defs>' +
  '<g clip-path="url(#agy-ico-clip)">' +
  '<rect x="14" y="20" width="152" height="140" fill="#3186FF"/>' +
  '<rect x="14" y="20" width="152" height="140" fill="url(#agy-ico-g)"/>' +
  '<rect x="14" y="20" width="152" height="140" fill="url(#agy-ico-r)"/>' +
  '<rect x="14" y="20" width="152" height="140" fill="url(#agy-ico-y)"/>' +
  '</g>' +
  '</svg>';

const ARCHIVE_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="21 8 21 21 3 21 3 8"/><rect x="1" y="3" width="22" height="5" rx="1.2"/><line x1="10" y1="12" x2="14" y2="12"/></svg>';

const UNARCHIVE_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="21 8 21 21 3 21 3 8"/><rect x="1" y="3" width="22" height="5" rx="1.2"/><polyline points="9.5 14.5 12 12 14.5 14.5"/><line x1="12" y1="12" x2="12" y2="17.5"/></svg>';

const TRASH_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6M9 6V3h6v3"/><line x1="10" y1="10" x2="10" y2="16"/><line x1="14" y1="10" x2="14" y2="16"/></svg>';

const RESTORE_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 11a9 9 0 1 1 2.6 6.4"/><polyline points="3 4 3 11 10 11"/></svg>';

const TOOL_ICONS = {
  // Claude Code tools
  Write: '📝',
  Edit: '✏️',
  MultiEdit: '✏️',
  NotebookEdit: '📓',
  Read: '📖',
  Bash: '💻',
  PowerShell: '💻',
  Glob: '🗂️',
  Grep: '🔍',
  Task: '🤖',
  Agent: '🧵',
  Workflow: '🧩',
  AskUserQuestion: '❓',
  ExitPlanMode: '📋',
  EnterPlanMode: '📋',
  SendMessage: '📨',
  ListAgents: '📋',
  WebFetch: '🌐',
  WebSearch: '🌐',
  // Codex tools
  Shell: '💻',
  FileChange: '📝',
  Plan: '🗂️',
  MCP: '🔌',
};

const PROVIDERS = {
  claude: {
    id: 'claude',
    label: 'Claude Code',
    shortLabel: 'Claude',
    effortTitle: '思考强度',
    effortToast: '思考强度',
    placeholder: '向 Claude Code 发送指令，输入 / 调用 Skill，Enter 发送 / Shift+Enter 换行',
    slashPrefix: '/',
    stopTitle: '停止正在运行的 Claude Code',
    modes: CLAUDE_MODES,
    modeSvgs: CLAUDE_MODE_SVGS,
  },
  codex: {
    id: 'codex',
    label: 'Codex',
    shortLabel: 'Codex',
    effortTitle: '推理强度',
    effortToast: '推理强度',
    placeholder: '向 Codex 发送指令，输入 / 或 $ 调用 Skill，Enter 发送 / Shift+Enter 换行',
    slashPrefix: '/',
    stopTitle: '停止正在运行的 Codex',
    modes: CODEX_MODES,
    modeSvgs: CODEX_MODE_SVGS,
  },
};

const state = {
  revision: 0,
  activeProvider: 'claude',
  latestRunIds: { claude: null, codex: null },
  config: {
    activeProvider: 'claude',
    model: '',
    effort: 'xhigh',
    ultracode: false,
    fastMode: false,
    permissionMode: 'auto',
    defaultCwd: '',
    effectiveCwd: '',
    followConversationCwd: true,
    notifyUpdates: true,
    waitTimeoutSec: 45,
    cwdSource: 'manual',
    conversationCwd: '',
  },
  availableModels: [],
  lastCodexSliderEffort: null,
  skills: [],
  attachments: [],
  runs: [],
  archivedRuns: [],
  trashedRuns: [],
  activeRun: null,
  selectedRunId: null,
  isNewDraft: false,
  switchingProvider: false,
  historyOpen: false,
  settingsOpen: false,
  settingsView: 'main', // 'main' | 'archive' | 'trash'
  emptyTrashConfirmUntil: 0,
  emptyTrashConfirmTimer: null,
  filesExpanded: false,
  filesExpandedRunId: null,
  subagentsExpanded: false,
  subagentsExpandedRunId: null,
  pickingCwd: false,
  waitTimeoutSavePending: false,
  cliStatus: null,
  checkingCli: false,
  pluginStatus: null,
  pluginBusy: false,
  pluginConfirmUntil: 0,
  uiMtimeAtLoad: 0,
  updateInfo: null,
  updateChecking: false,
  updateCheckingSilent: false,
  updateApplying: false,
  updateConfirmUntil: 0,
  lastAutoUpdateCheckAt: 0,
  notifiedReleaseKey: '',
  // Monotonic seq of the last focusRequest consumed from app_get_state.
  lastFocusSeq: 0,
  openPopover: null, // 'model' | 'mode' | 'extra' | 'context' | 'slash' | 'usage' | null
  slashQuery: '',
  slashRange: null, // { start, end }
  slashTriggeredByTyping: false,
  slashActiveIdx: 0,
  slashPrefix: '/',
  contextFiles: [],
  contextCwd: '',
  contextLoading: false,
  contextActiveIdx: 0,
  contextSearchTimer: null,
  mentionRange: null, // { start, end } when triggered via @
  uploadingCount: 0,
  expandedThinking: new Set(),
  expandedTools: new Set(),
  expandedPrompts: new Set(),
  // Independent subagent view: { runId, subagentId } | null
  subagentView: null,
  // Per-request interaction drafts keyed by requestId so polling never resets input.
  interactionDrafts: new Map(),
  pollInFlight: false,
  pollTimer: null,
  stickToBottom: true,
  // Focus-race guards: which runs we've already seen, and a monotonic epoch bumped
  // whenever the user deliberately changes the view (new draft / history pick / engine).
  knownRunIds: new Set(),
  hasInitializedRuns: false,
  viewEpoch: 0,
  // ArrowUp / ArrowDown prompt history: -1 means the live draft is showing.
  promptHistoryIdx: -1,
  promptHistoryDraft: '',
  promptHistorySnapshot: [],
};

const els = {
  liveStatusPill: document.getElementById('liveStatusPill'),
  liveStatusText: document.getElementById('liveStatusText'),
  btnHistory: document.getElementById('btnHistory'),
  btnSettings: document.getElementById('btnSettings'),
  runCount: document.getElementById('runCount'),
  btnNew: document.getElementById('btnNew'),
  historyDrawer: document.getElementById('historyDrawer'),
  settingsDrawer: document.getElementById('settingsDrawer'),
  btnOpenArchived: document.getElementById('btnOpenArchived'),
  btnOpenTrash: document.getElementById('btnOpenTrash'),
  archivedCountBadge: document.getElementById('archivedCountBadge'),
  trashCountBadge: document.getElementById('trashCountBadge'),
  btnBackSettings: document.getElementById('btnBackSettings'),
  btnBackSettingsTrash: document.getElementById('btnBackSettingsTrash'),
  archiveViewTitle: document.getElementById('archiveViewTitle'),
  trashViewTitle: document.getElementById('trashViewTitle'),
  btnEmptyTrash: document.getElementById('btnEmptyTrash'),
  archivedList: document.getElementById('archivedList'),
  trashList: document.getElementById('trashList'),
  engineBadge: document.getElementById('engineBadge'),
  engineBadgeText: document.getElementById('engineBadgeText'),
  engineClaudeStatus: document.getElementById('engineClaudeStatus'),
  engineCodexStatus: document.getElementById('engineCodexStatus'),
  cliStatusText: document.getElementById('cliStatusText'),
  btnCheckCli: document.getElementById('btnCheckCli'),
  cliMissingBanner: document.getElementById('cliMissingBanner'),
  cliMissingTitle: document.getElementById('cliMissingTitle'),
  cliMissingDesc: document.getElementById('cliMissingDesc'),
  cliMissingCommand: document.getElementById('cliMissingCommand'),
  btnCopyCliCmd: document.getElementById('btnCopyCliCmd'),
  btnRecheckCli: document.getElementById('btnRecheckCli'),
  btnSwitchOtherEngine: document.getElementById('btnSwitchOtherEngine'),
  headerRunTitle: document.getElementById('headerRunTitle'),
  btnEngineClaude: document.getElementById('btnEngineClaude'),
  btnEngineCodex: document.getElementById('btnEngineCodex'),
  btnPickCwd: document.getElementById('btnPickCwd'),
  chkFollowCwd: document.getElementById('chkFollowCwd'),
  cwdStatusHint: document.getElementById('cwdStatusHint'),
  btnOpenGithub: document.getElementById('btnOpenGithub'),
  chkNotifyUpdate: document.getElementById('chkNotifyUpdate'),
  pluginStatusLine: document.getElementById('pluginStatusLine'),
  btnPluginRefresh: document.getElementById('btnPluginRefresh'),
  btnCheckUpdate: document.getElementById('btnCheckUpdate'),
  btnApplyUpdate: document.getElementById('btnApplyUpdate'),
  toast: document.getElementById('toast'),
  runStrip: document.getElementById('runStrip'),
  runEngineTag: document.getElementById('runEngineTag'),
  runSourceTag: document.getElementById('runSourceTag'),
  runTurnsChip: document.getElementById('runTurnsChip'),
  runArchivedBanner: document.getElementById('runArchivedBanner'),
  runTrashedBanner: document.getElementById('runTrashedBanner'),
  btnUnarchiveActive: document.getElementById('btnUnarchiveActive'),
  btnRestoreActive: document.getElementById('btnRestoreActive'),
  btnPurgeActive: document.getElementById('btnPurgeActive'),
  runFilesRow: document.getElementById('runFilesRow'),
  runSubagentsBar: document.getElementById('runSubagentsBar'),
  subagentBar: document.getElementById('subagentBar'),
  interactionSheet: document.getElementById('interactionSheet'),
  timelineStage: document.getElementById('timelineStage'),
  timeline: document.getElementById('timeline'),
  timelineNav: document.getElementById('timelineNav'),
  timelineNavTooltip: document.getElementById('timelineNavTooltip'),
  timelineNavTipTitle: document.getElementById('timelineNavTipTitle'),
  timelineNavTipMeta: document.getElementById('timelineNavTipMeta'),
  btnScrollBottom: document.getElementById('btnScrollBottom'),
  modelPopover: document.getElementById('modelPopover'),
  modelList: document.getElementById('modelList'),
  btnReloadModels: document.getElementById('btnReloadModels'),
  effortRow: document.getElementById('effortRow'),
  effortTitleText: document.getElementById('effortTitleText'),
  effortLabelText: document.getElementById('effortLabelText'),
  effortSliderWrap: document.getElementById('effortSliderWrap'),
  ultracodeRow: document.getElementById('ultracodeRow'),
  chkUltracode: document.getElementById('chkUltracode'),
  codexPersistentRow: document.getElementById('codexPersistentRow'),
  codexPersistentDesc: document.getElementById('codexPersistentDesc'),
  chkCodexPersistent: document.getElementById('chkCodexPersistent'),
  codexFastModeRow: document.getElementById('codexFastModeRow'),
  codexFastModeDesc: document.getElementById('codexFastModeDesc'),
  chkCodexFastMode: document.getElementById('chkCodexFastMode'),
  modePopover: document.getElementById('modePopover'),
  modeList: document.getElementById('modeList'),
  extraPopover: document.getElementById('extraPopover'),
  btnUploadFile: document.getElementById('btnUploadFile'),
  btnAddContext: document.getElementById('btnAddContext'),
  fileUploadInput: document.getElementById('fileUploadInput'),
  contextPopover: document.getElementById('contextPopover'),
  btnReloadContext: document.getElementById('btnReloadContext'),
  contextSearchInput: document.getElementById('contextSearchInput'),
  contextCwdHint: document.getElementById('contextCwdHint'),
  contextList: document.getElementById('contextList'),
  slashPopover: document.getElementById('slashPopover'),
  slashHeaderTitle: document.getElementById('slashHeaderTitle'),
  btnReloadSkills: document.getElementById('btnReloadSkills'),
  slashList: document.getElementById('slashList'),
  btnContextUsage: document.getElementById('btnContextUsage'),
  contextPercentText: document.getElementById('contextPercentText'),
  contextRateWrap: document.getElementById('contextRateWrap'),
  contextRateText: document.getElementById('contextRateText'),
  contextUsagePopover: document.getElementById('contextUsagePopover'),
  cuCacheLabel: document.getElementById('cuCacheLabel'),
  cuCachePct: document.getElementById('cuCachePct'),
  cuCacheCheck: document.getElementById('cuCacheCheck'),
  cuModelName: document.getElementById('cuModelName'),
  cuPercent: document.getElementById('cuPercent'),
  cuUsedTotal: document.getElementById('cuUsedTotal'),
  cuSegCacheRead: document.getElementById('cuSegCacheRead'),
  cuSegInput: document.getElementById('cuSegInput'),
  cuSegCacheCreate: document.getElementById('cuSegCacheCreate'),
  cuSegOutput: document.getElementById('cuSegOutput'),
  cuCompactMark: document.getElementById('cuCompactMark'),
  cuCompactHint: document.getElementById('cuCompactHint'),
  cuRateValue: document.getElementById('cuRateValue'),
  cuRateBadge: document.getElementById('cuRateBadge'),
  cuInputPct: document.getElementById('cuInputPct'),
  cuInputTokens: document.getElementById('cuInputTokens'),
  cuCacheReadPct: document.getElementById('cuCacheReadPct'),
  cuCacheReadTokens: document.getElementById('cuCacheReadTokens'),
  cuCacheCreateRow: document.getElementById('cuCacheCreateRow'),
  cuCacheCreatePct: document.getElementById('cuCacheCreatePct'),
  cuCacheCreateTokens: document.getElementById('cuCacheCreateTokens'),
  cuOutputNote: document.getElementById('cuOutputNote'),
  cuOutputTokens: document.getElementById('cuOutputTokens'),
  cuActions: document.getElementById('cuActions'),
  cuCompactBtn: document.getElementById('cuCompactBtn'),
  btnExtra: document.getElementById('btnExtra'),
  btnSlash: document.getElementById('btnSlash'),
  composerBox: document.getElementById('composerBox'),
  composerAttachments: document.getElementById('composerAttachments'),
  resumeWrap: document.getElementById('resumeWrap'),
  chkResume: document.getElementById('chkResume'),
  resumeLabel: document.getElementById('resumeLabel'),
  cwdInput: document.getElementById('cwdInput'),
  waitTimeoutInput: document.getElementById('waitTimeoutInput'),
  promptHighlight: document.getElementById('promptHighlight'),
  promptInput: document.getElementById('promptInput'),
  btnModelPicker: document.getElementById('btnModelPicker'),
  selectedModelText: document.getElementById('selectedModelText'),
  selectedEffortText: document.getElementById('selectedEffortText'),
  selectedUltracodeTag: document.getElementById('selectedUltracodeTag'),
  selectedFastModeTag: document.getElementById('selectedFastModeTag'),
  btnModePicker: document.getElementById('btnModePicker'),
  selectedModeIcon: document.getElementById('selectedModeIcon'),
  selectedModeText: document.getElementById('selectedModeText'),
  actionBtnWrap: document.getElementById('actionBtnWrap'),
  bootLoading: document.getElementById('bootLoading'),
  bootLoadingText: document.getElementById('bootLoadingText'),
  btnBootRetry: document.getElementById('btnBootRetry'),
  ultraFullAccessModal: document.getElementById('ultraFullAccessModal'),
  btnUltraModalClose: document.getElementById('btnUltraModalClose'),
  btnUltraUseFullAccess: document.getElementById('btnUltraUseFullAccess'),
  btnUltraContinue: document.getElementById('btnUltraContinue'),
};

function showToast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.add('show');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => els.toast.classList.remove('show'), 2200);
}

// ---------------------------------------------------------------------------
// First-paint loading layer.
// The overlay itself is plain HTML/CSS in template.html, so the browser paints it
// before this bundle parses. These helpers only drive its text and fade-out.
// ---------------------------------------------------------------------------

let hasInitialPayload = false;
let bootHidden = false;
let bootHideTimer = null;

function setBootLoadingText(text) {
  if (els.bootLoadingText && text) els.bootLoadingText.textContent = text;
}

function hideBootLoading() {
  if (bootHidden || !els.bootLoading) return;
  bootHidden = true;
  clearTimeout(bootHideTimer);
  els.bootLoading.classList.add('is-hidden');
  // 220ms opacity transition + slack, then take it out of the layout entirely.
  bootHideTimer = setTimeout(() => {
    els.bootLoading?.classList.add('is-gone');
  }, 240);
}

function showBootError(message) {
  if (!els.bootLoading) return;
  bootHidden = false;
  clearTimeout(bootHideTimer);
  els.bootLoading.classList.remove('is-hidden', 'is-gone');
  els.bootLoading.classList.add('has-error');
  setBootLoadingText(message || '连接 MCP Server 失败');
  if (els.btnBootRetry) els.btnBootRetry.style.display = 'inline-flex';
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatDuration(ms) {
  if (!ms || ms < 0) return '0s';
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${s}s`;
}

// Compact token counts: <1000 as-is, then 1.2k / 68.2k / 1.0M.
function formatTokenCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1000) return String(Math.round(n));
  if (n < 1000000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1000000).toFixed(1)}M`;
}

function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return d.toTimeString().slice(0, 8);
}

function renderSimpleMarkdown(text) {
  const escaped = escapeHtml(text || '');
  // Fenced code blocks
  let html = escaped.replace(/```([\w-]*)\n([\s\S]*?)```/g, (_, _lang, code) => `<pre><code>${code}</code></pre>`);
  // Inline code
  html = html.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  // Bold
  html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  return html;
}

function toFileUri(filePath) {
  if (!filePath) return null;
  const normalized = String(filePath).replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(normalized)) {
    return 'file:///' + encodeURI(normalized);
  }
  if (normalized.startsWith('/')) {
    return 'file://' + encodeURI(normalized);
  }
  return null;
}

function baseName(filePath) {
  if (!filePath) return '';
  const parts = String(filePath).split(/[/\\]/);
  return parts[parts.length - 1] || filePath;
}

function providerDef(id = state.activeProvider) {
  return PROVIDERS[id === 'codex' ? 'codex' : 'claude'];
}

function providerLabel(id, short = false) {
  const def = providerDef(id);
  return short ? def.shortLabel : def.label;
}

function effortLabelsFor(provider = state.activeProvider) {
  return provider === 'codex' ? CODEX_EFFORT_LABELS : CLAUDE_EFFORT_LABELS;
}

function effortLabel(id, provider = state.activeProvider) {
  const labels = effortLabelsFor(provider);
  if (labels[id]) return labels[id];
  return (
    CLAUDE_EFFORT_LABELS[id] ||
    CODEX_EFFORT_LABELS[id] ||
    id ||
    (provider === 'codex' ? '高' : 'High')
  );
}

function modeInfo(id) {
  const modes = providerDef().modes;
  return modes.find((m) => m.id === id) || modes[0];
}

// Each engine uses its own native effort tiers:
// - Claude Code: low / medium / high / xhigh / max (plus separate Ultracode toggle below slider)
// - Codex: per-model slider tiers from models_cache.json (none / minimal / low / medium / high / xhigh / max / ultra);
//   Persistent and Fast mode (1.5x) live in dedicated toggles below the slider, matching Codex client UX.
function modelSupportsPersistent(modelInfo) {
  return (
    Array.isArray(modelInfo?.supportedReasoningLevels) &&
    modelInfo.supportedReasoningLevels.includes('persistent')
  );
}

function modelSupportsFastMode(modelInfo) {
  if (!modelInfo || typeof modelInfo !== 'object') return true;
  return modelInfo.supportsFastMode !== false;
}

function levelsForModel(modelInfo, provider = state.activeProvider) {
  const labels = effortLabelsFor(provider);
  if (provider === 'codex') {
    const rawSet = new Set(
      Array.isArray(modelInfo?.supportedReasoningLevels)
        ? modelInfo.supportedReasoningLevels.filter((id) => labels[id] && id !== 'persistent')
        : []
    );
    const matched = CODEX_SLIDER_EFFORT_IDS.filter((id) => rawSet.has(id));
    const ids = matched.length >= 2 ? matched : CODEX_FALLBACK_EFFORT_IDS;
    return ids.map((id) => ({ id, label: labels[id] || id }));
  }
  const supported = Array.isArray(modelInfo?.supportedReasoningLevels)
    ? modelInfo.supportedReasoningLevels.filter((id) => labels[id])
    : [];
  const ids = supported.length >= 2 ? supported : CLAUDE_EFFORT_IDS;
  return ids.map((id) => ({ id, label: labels[id] || id }));
}

function isUltracodeActive() {
  return state.activeProvider === 'claude' && Boolean(state.config.ultracode);
}

function isCodexPersistentActive() {
  return state.activeProvider === 'codex' && state.config.effort === 'persistent';
}

function isCodexFastModeActive() {
  return state.activeProvider === 'codex' && Boolean(state.config.fastMode);
}

function resolveCodexSliderFallback(modelInfo) {
  const sliderLevels = levelsForModel(modelInfo, 'codex');
  const ids = sliderLevels.map((l) => l.id);
  if (state.lastCodexSliderEffort && ids.includes(state.lastCodexSliderEffort)) {
    return state.lastCodexSliderEffort;
  }
  if (modelInfo?.suggestedEffort && ids.includes(modelInfo.suggestedEffort)) {
    return modelInfo.suggestedEffort;
  }
  if (ids.includes('xhigh')) return 'xhigh';
  if (ids.includes('high')) return 'high';
  return ids[0] || 'high';
}

function renderUltracodeState() {
  const isClaude = state.activeProvider === 'claude';
  const isCodex = state.activeProvider === 'codex';
  const ultracodeActive = isUltracodeActive();
  const info = currentModelInfo();

  if (els.ultracodeRow) {
    els.ultracodeRow.classList.toggle('visible', isClaude);
    els.ultracodeRow.classList.toggle('active', ultracodeActive);
  }
  if (els.chkUltracode) {
    els.chkUltracode.checked = ultracodeActive;
  }

  const persistentSupported = isCodex && modelSupportsPersistent(info);
  const persistentActive = isCodexPersistentActive();
  const persistentDisabled = isCodex && !persistentSupported && !persistentActive;
  if (els.codexPersistentRow) {
    els.codexPersistentRow.classList.toggle('visible', isCodex);
    els.codexPersistentRow.classList.toggle('active', persistentActive);
    els.codexPersistentRow.classList.toggle('is-disabled', persistentDisabled);
  }
  if (els.chkCodexPersistent) {
    els.chkCodexPersistent.checked = persistentActive;
    els.chkCodexPersistent.disabled = persistentDisabled;
  }
  if (els.codexPersistentDesc) {
    els.codexPersistentDesc.textContent = persistentDisabled
      ? '当前模型不支持 Persistent'
      : '持续深度推进长耗时任务（替代上方思考强度）';
  }

  const fastSupported = isCodex && modelSupportsFastMode(info);
  const fastActive = isCodexFastModeActive();
  const fastDisabled = isCodex && !fastSupported && !fastActive;
  if (els.codexFastModeRow) {
    els.codexFastModeRow.classList.toggle('visible', isCodex);
    els.codexFastModeRow.classList.toggle('active', fastActive);
    els.codexFastModeRow.classList.toggle('is-disabled', fastDisabled);
  }
  if (els.chkCodexFastMode) {
    els.chkCodexFastMode.checked = fastActive;
    els.chkCodexFastMode.disabled = fastDisabled;
  }
  if (els.codexFastModeDesc) {
    els.codexFastModeDesc.textContent = fastDisabled
      ? '当前模型不支持快速模式'
      : '1.5 倍速度，用量更多（独立于思考强度）';
  }

  if (els.selectedEffortText) {
    els.selectedEffortText.textContent = effortLabel(state.config.effort);
    const color = effortSlider?.getColor?.(state.config.effort);
    if (color) els.selectedEffortText.style.color = color;
  }
  if (els.selectedUltracodeTag) {
    els.selectedUltracodeTag.style.display = ultracodeActive ? 'inline-flex' : 'none';
  }
  if (els.selectedFastModeTag) {
    els.selectedFastModeTag.style.display = fastActive ? 'inline-flex' : 'none';
  }
}

function currentModelInfo() {
  return state.availableModels.find((m) => m.model === state.config.model) || null;
}

function syncEffortLevels() {
  const info = currentModelInfo();
  const levels = levelsForModel(info);
  if (state.activeProvider === 'codex' && state.config.effort === 'persistent') {
    if (modelSupportsPersistent(info)) {
      const underlying = resolveCodexSliderFallback(info);
      effortSlider.setLevels(levels, underlying, info?.suggestedEffort);
      effortSlider.setOverride({ id: 'persistent', label: effortLabel('persistent', 'codex') });
      renderUltracodeState();
      return;
    }
    const fallback = resolveCodexSliderFallback(info);
    effortSlider.setOverride(null);
    const chosen = effortSlider.setLevels(levels, fallback, info?.suggestedEffort);
    if (chosen && chosen !== state.config.effort) {
      state.config.effort = chosen;
      state.lastCodexSliderEffort = chosen;
      updateConfig({ effort: chosen }).catch(() => {});
    }
    renderUltracodeState();
    return;
  }

  effortSlider.setOverride(null);
  const chosen = effortSlider.setLevels(
    levels,
    state.config.effort,
    info?.suggestedEffort
  );
  if (state.activeProvider === 'codex' && chosen && chosen !== 'persistent') {
    state.lastCodexSliderEffort = chosen;
  }
  if (chosen && chosen !== state.config.effort) {
    state.config.effort = chosen;
    updateConfig({ effort: chosen }).catch(() => {});
  }
  renderUltracodeState();
}

// Track user scroll position so auto-scroll doesn't fight manual reading
let timelineNavScrollRaf = 0;

function updateScrollToBottomBtn() {
  const btn = els.btnScrollBottom;
  if (!btn || !els.timeline) return;
  const el = els.timeline;
  const overflow = el.scrollHeight - el.clientHeight;
  const dist = overflow - el.scrollTop;
  const show = overflow > 24 && dist > 64;
  btn.classList.toggle('visible', show);
  btn.setAttribute('aria-hidden', show ? 'false' : 'true');
}

els.timeline.addEventListener('scroll', () => {
  const el = els.timeline;
  state.stickToBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
  updateScrollToBottomBtn();
  if (!timelineNavScrollRaf) {
    timelineNavScrollRaf = requestAnimationFrame(() => {
      timelineNavScrollRaf = 0;
      updateActiveTimelineNavTick();
    });
  }
});

els.btnScrollBottom?.addEventListener('click', () => {
  state.stickToBottom = true;
  els.timeline.scrollTop = els.timeline.scrollHeight;
  updateScrollToBottomBtn();
  updateActiveTimelineNavTick();
});

// ---------------------------------------------------------------------------
// Local Sidecar bridge (127.0.0.1 direct connection — no MCP App / remote shim)
// ---------------------------------------------------------------------------

let liveClockTimer = null;
let hostWorkspaceCwd = '';
let hostWorkspaceSyncSeq = 0;
let hostWorkspaceAppliedSeq = 0;

function currentConvId() {
  const params = new URLSearchParams(window.location.search || '');
  return window.sidecar?.conversationId || params.get('conversationId') || '';
}

function currentHostWorkspaceCwd() {
  return hostWorkspaceCwd || '';
}

// Convert a host workspace URI (file:///C:/repo or file:///home/me/repo) to a
// local path. Non-file URIs (e.g. remote workspaces) are ignored.
function workspaceUriToPath(uri) {
  if (!uri || typeof uri !== 'string' || !/^file:\/\//i.test(uri)) return '';
  try {
    const u = new URL(uri);
    let p = decodeURIComponent(u.pathname || '');
    if (/^\/[a-zA-Z]:\//.test(p)) p = p.slice(1);
    if (u.host) p = `//${u.host}${p}`;
    const trimmed = p.replace(/\/+$/, '');
    if (/^[a-zA-Z]:$/.test(trimmed)) return `${trimmed}/`;
    return trimmed || (u.host ? `//${u.host}` : '/');
  } catch {
    return '';
  }
}

function syncHostWorkspace(uris) {
  const list = Array.isArray(uris) ? uris : [];
  const fileUri = list.find((u) => typeof u === 'string' && /^file:\/\//i.test(u));
  const next = fileUri ? workspaceUriToPath(fileUri) : '';
  const changed = next !== hostWorkspaceCwd;
  hostWorkspaceCwd = next;
  return changed;
}

function applyHostWorkspaceUris(uris, seq, { notify = false } = {}) {
  if (disposed || !Array.isArray(uris) || seq < hostWorkspaceAppliedSeq) return false;
  hostWorkspaceAppliedSeq = seq;
  const changed = syncHostWorkspace(uris);
  if (notify) {
    if (changed && hasInitialPayload) {
      requestImmediatePoll();
    }
    renderCwdSettings();
  }
  return changed;
}

async function refreshHostWorkspace({ timeoutMs = 250 } = {}) {
  if (typeof window.sidecar?.getWorkspaceUris !== 'function') return false;
  const seq = ++hostWorkspaceSyncSeq;
  let timer = null;
  let timedOut = false;
  try {
    const workspacePromise = Promise.resolve(window.sidecar.getWorkspaceUris())
      .then((uris) => {
        const changed = applyHostWorkspaceUris(uris, seq);
        if (timedOut && changed && !disposed) {
          if (hasInitialPayload) requestImmediatePoll();
          renderCwdSettings();
        }
        return changed;
      })
      .catch(() => false);
    return await Promise.race([
      workspacePromise,
      new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve(false);
        }, timeoutMs);
      }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function syncHostWorkspaceAndPoll({ timeoutMs = 250 } = {}) {
  if (disposed) return;
  refreshHostWorkspace({ timeoutMs }).then((changed) => {
    if (disposed) return;
    if (changed && hasInitialPayload) {
      requestImmediatePoll();
    }
    renderCwdSettings();
  });
}

async function openWorkspaceFile(filePath) {
  const uri = toFileUri(filePath);
  if (!uri) {
    showToast('无法解析文件路径');
    return;
  }
  if (window.sidecar?.ui?.toggleAuxPane) {
    window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri });
    return;
  }
  try {
    await navigator.clipboard?.writeText(filePath);
  } catch {
    // ignore clipboard permission errors
  }
  showToast('已复制路径: ' + baseName(filePath));
}

function remoteFetch() {
  return window.sidecar?.fetch
    ? window.sidecar.fetch.bind(window.sidecar)
    : window.fetch.bind(window);
}

async function callServer(name, args = {}, options = undefined) {
  const params = new URLSearchParams(window.location.search || '');
  const token = params.get('token') || '';
  let url = '/api/tool';
  const headers = { 'Content-Type': 'application/json' };
  // Without preload.js (opened directly in a browser), fall back to plain fetch
  // and pass the token as a query parameter.
  if (!window.sidecar?.fetch && token) {
    headers['X-Sidecar-Token'] = token;
    url += '?token=' + encodeURIComponent(token);
  }

  const controller = options?.timeout ? new AbortController() : null;
  let timer = null;
  if (controller) {
    timer = setTimeout(() => controller.abort(), options.timeout);
  }

  try {
    const res = await remoteFetch()(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name,
        arguments: args,
        conversationId: currentConvId(),
        workspaceCwd: currentHostWorkspaceCwd(),
      }),
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(text || `HTTP ${res.status}`);
    }
    const result = await res.json();
    if (result?.isError) {
      const errText = result?.content?.[0]?.text || `工具 ${name} 调用失败`;
      throw new Error(errText);
    }
    return result?.structuredContent ?? null;
  } finally {
    clearTimeout(timer);
  }
}

// Cache full run payloads by runId so earlier turns of the same resumed session
// render continuously inside one conversation view without re-fetching.
const runCache = new Map();
const hydratingRunIds = new Set();

function threadKeyForRun(r) {
  if (!r) return '';
  const provider = r.provider || 'claude';
  return r.sessionId ? `${provider}:${r.sessionId}` : `run:${r.id}`;
}

function groupRunsIntoThreads(
  runsList,
  { sortByArchivedAt = false, sortByTrashedAt = false } = {}
) {
  const byKey = new Map();
  for (const r of runsList || []) {
    const key = threadKeyForRun(r);
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = [];
      byKey.set(key, bucket);
    }
    bucket.push(r);
  }
  const threads = [];
  for (const [key, list] of byKey) {
    list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const firstRun = list[0];
    const latestRun = list[list.length - 1];
    let totalTurns = 0;
    let totalDurationMs = 0;
    let archivedAt = 0;
    let trashedAt = 0;
    const files = [];
    const seenFiles = new Set();
    for (const r of list) {
      totalTurns += r.numTurns || 0;
      totalDurationMs += r.durationMs || 0;
      archivedAt = Math.max(archivedAt, r.archivedAt || r.createdAt || 0);
      trashedAt = Math.max(trashedAt, r.trashedAt || r.createdAt || 0);
      const full = runCache.get(r.id);
      const rFiles = (full?.modifiedFiles || r.modifiedFiles || []);
      for (const fp of rFiles) {
        if (fp && !seenFiles.has(fp)) {
          seenFiles.add(fp);
          files.push(fp);
        }
      }
    }
    threads.push({
      key,
      provider: latestRun.provider || 'claude',
      sessionId: latestRun.sessionId || firstRun.sessionId || null,
      runs: list,
      firstRun,
      latestRun,
      totalTurns,
      totalDurationMs,
      modifiedFiles: files,
      archivedAt,
      trashedAt,
      isArchived: list.every((r) => Boolean(r.archived)),
      isTrashed: list.every((r) => Boolean(r.trashed)),
      isRunning: list.some((r) => r.status === 'running'),
      runningRun: list.find((r) => r.status === 'running') || null,
    });
  }
  if (sortByArchivedAt) {
    threads.sort((a, b) => (b.archivedAt || 0) - (a.archivedAt || 0));
  } else if (sortByTrashedAt) {
    threads.sort((a, b) => (b.trashedAt || 0) - (a.trashedAt || 0));
  } else {
    // Running conversations float to the top so a background task is always visible
    // on the first page; within each group keep newest activity first.
    threads.sort((a, b) => {
      if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
      return (b.latestRun.createdAt || 0) - (a.latestRun.createdAt || 0);
    });
  }
  return threads;
}

function getAllKnownRuns() {
  const byId = new Map();
  for (const r of state.runs || []) {
    if (r?.id) byId.set(r.id, r);
  }
  for (const r of state.archivedRuns || []) {
    if (r?.id && !byId.has(r.id)) byId.set(r.id, r);
  }
  for (const r of state.trashedRuns || []) {
    if (r?.id && !byId.has(r.id)) byId.set(r.id, r);
  }
  return Array.from(byId.values());
}

function getActiveThread() {
  const run = !state.isNewDraft ? state.activeRun : null;
  if (!run) return null;
  const key = threadKeyForRun(run);
  const runProvider = run.provider || 'claude';
  const matched = getAllKnownRuns().filter((r) => {
    if (run.sessionId) {
      return r.sessionId === run.sessionId && (r.provider || 'claude') === runProvider;
    }
    return r.id === run.id;
  });
  if (!matched.some((r) => r.id === run.id)) {
    matched.push(run);
  }
  matched.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  const fullRuns = matched.map((r) => {
    if (r.id === run.id) return run;
    const cached = runCache.get(r.id);
    return cached || r;
  });
  const firstRun = fullRuns[0];
  const latestRun = fullRuns[fullRuns.length - 1];
  let totalTurns = 0;
  const files = [];
  const seenFiles = new Set();
  for (const r of fullRuns) {
    totalTurns += r.numTurns || 0;
    for (const fp of r.modifiedFiles || []) {
      if (fp && !seenFiles.has(fp)) {
        seenFiles.add(fp);
        files.push(fp);
      }
    }
  }
  return {
    key,
    provider: runProvider,
    sessionId: run.sessionId || null,
    runs: fullRuns,
    firstRun,
    latestRun,
    totalTurns,
    modifiedFiles: files,
    isArchived: Boolean(run.archived || fullRuns.every((r) => Boolean(r.archived))),
    isTrashed: Boolean(run.trashed || fullRuns.every((r) => Boolean(r.trashed))),
  };
}

function hasContextUsage(cu) {
  return Boolean(cu) && ((Number(cu.usedTokens) || 0) > 0 || cu.tokensPerSec != null);
}

// The active run's own usage is preferred, but a brand-new follow-up turn reports
// nothing until its first usage event. In that gap, keep showing the previous run's
// usage from the same thread so the ring doesn't blink out and back in.
function getActiveContextUsage() {
  if (state.isNewDraft) return null;
  const active = state.activeRun?.contextUsage;
  if (hasContextUsage(active)) return active;
  const runs = getActiveThread()?.runs;
  if (!Array.isArray(runs)) return null;
  for (let i = runs.length - 1; i >= 0; i--) {
    const r = runs[i];
    if (!r) continue;
    const cu = runCache.get(r.id)?.contextUsage || r.contextUsage;
    if (hasContextUsage(cu)) return cu;
  }
  return null;
}

function hydrateThreadRuns(thread) {
  if (!thread || !thread.runs) return;
  for (const r of thread.runs) {
    if (r.id === state.activeRun?.id) continue;
    const cached = runCache.get(r.id);
    const needsFetch = !cached || !Array.isArray(cached.events) || (typeof r.revision === 'number' && (cached.revision || 0) < r.revision);
    if (!needsFetch || hydratingRunIds.has(r.id)) continue;
    hydratingRunIds.add(r.id);
    callServer('app_get_state', { selectedRunId: r.id })
      .then((res) => {
        if (res?.activeRun && res.activeRun.id === r.id) {
          runCache.set(r.id, res.activeRun);
          renderRunStrip();
          renderTimeline();
          renderContextUsage();
        }
      })
      .catch(() => {
        // ignore transient hydration error
      })
      .finally(() => {
        hydratingRunIds.delete(r.id);
      });
  }
}

function applyPayload(payload, { autoFocusLatest = false, expectedEpoch = null } = {}) {
  // A new focus request wins over this (possibly stale) payload. The follow-up
  // app_get_state for the focused run renders the correct view.
  if (payload?.focusRequest && consumeFocusRequest(payload.focusRequest)) {
    if (payload.unchanged) {
      if (payload.revision) state.revision = payload.revision;
      updateLiveClock();
    }
    return;
  }
  if (!payload || payload.unchanged) {
    if (payload?.revision) state.revision = payload.revision;
    updateLiveClock();
    return;
  }

  // Detect a genuinely new latest run BEFORE merging knownRunIds. The server keeps
  // returning the same running run on every 650ms poll, so comparing against
  // state.activeRun (which becomes undefined after "+ 新对话") used to drag the user
  // back into the old conversation on every tick.
  const isBrandNewLatest = Boolean(
    state.hasInitializedRuns && payload.latestRunId && !state.knownRunIds.has(payload.latestRunId)
  );
  if (Array.isArray(payload.runs)) {
    for (const r of payload.runs) {
      if (r?.id) state.knownRunIds.add(r.id);
    }
  }
  if (Array.isArray(payload.archivedRuns)) {
    for (const r of payload.archivedRuns) {
      if (r?.id) state.knownRunIds.add(r.id);
    }
  }
  if (Array.isArray(payload.trashedRuns)) {
    for (const r of payload.trashedRuns) {
      if (r?.id) state.knownRunIds.add(r.id);
    }
  }
  if (payload.latestRunId) state.knownRunIds.add(payload.latestRunId);
  if (payload.activeRun?.id) state.knownRunIds.add(payload.activeRun.id);
  state.hasInitializedRuns = true;

  // Background data is always safe to merge, even for stale responses.
  if (typeof payload.revision === 'number') state.revision = payload.revision;
  if (Array.isArray(payload.runs)) state.runs = payload.runs;
  if (Array.isArray(payload.archivedRuns)) state.archivedRuns = payload.archivedRuns;
  if (Array.isArray(payload.trashedRuns)) state.trashedRuns = payload.trashedRuns;
  if (payload.latestRunIds && typeof payload.latestRunIds === 'object') {
    state.latestRunIds = {
      claude: payload.latestRunIds.claude || null,
      codex: payload.latestRunIds.codex || null,
    };
  }

  // Only a genuinely brand-new running task of the active engine (e.g. Antigravity
  // just dispatched one) may steal focus — never the other engine's runs, and never
  // a run we already knew about.
  const newest = isBrandNewLatest ? payload.runs?.find((r) => r.id === payload.latestRunId) : null;
  const newestProvider = newest?.provider || 'claude';
  const shouldAutoFocus = Boolean(
    autoFocusLatest &&
      isBrandNewLatest &&
      newest &&
      newest.status === 'running' &&
      newestProvider === state.activeProvider
  );

  // A response issued before the user deliberately changed the view (new draft,
  // history pick, engine switch) must never overwrite that view. The one exception
  // is a genuinely brand-new running task — that is real news, not a stale focus.
  const stale = expectedEpoch !== null && expectedEpoch !== state.viewEpoch;
  if (stale && !shouldAutoFocus) {
    renderControls();
    renderHistoryDrawer();
    renderSettingsDrawer();
    return;
  }

  if (payload.activeProvider && PROVIDERS[payload.activeProvider]) {
    state.activeProvider = payload.activeProvider;
  }
  if (payload.config) state.config = payload.config;
  if (Array.isArray(payload.availableModels)) state.availableModels = payload.availableModels;
  if (Array.isArray(payload.skills)) state.skills = payload.skills;
  if (payload.cliStatus && typeof payload.cliStatus === 'object') {
    state.cliStatus = payload.cliStatus;
  }

  const prevActiveRunId = state.activeRun?.id || null;
  if (shouldAutoFocus) {
    state.isNewDraft = false;
    state.selectedRunId = newest.id;
    const isNewestActive = payload.activeRun && payload.activeRun.id === newest.id;
    state.activeRun = isNewestActive ? payload.activeRun : newest;
    if (isNewestActive) runCache.set(newest.id, payload.activeRun);
  } else if (!state.isNewDraft) {
    const runProvider = payload.activeRun ? payload.activeRun.provider || 'claude' : null;
    if (payload.activeRun && runProvider === state.activeProvider) {
      state.activeRun = payload.activeRun;
      state.selectedRunId = payload.activeRun.id;
      runCache.set(payload.activeRun.id, payload.activeRun);
    } else if (payload.activeRun && runProvider !== state.activeProvider) {
      // Server fell back to the other engine's latest run (e.g. selectedRunId omitted/deleted);
      // never let another engine's run hijack activeProvider.
      const keepExisting =
        state.activeRun &&
        (state.activeRun.provider || 'claude') === state.activeProvider &&
        (state.runs.some((r) => r.id === state.activeRun.id) ||
          state.archivedRuns.some((r) => r.id === state.activeRun.id) ||
          state.trashedRuns.some((r) => r.id === state.activeRun.id));
      if (!keepExisting) {
        state.activeRun = null;
        state.selectedRunId = state.latestRunIds?.[state.activeProvider] || null;
      }
    } else if (!state.selectedRunId) {
      state.selectedRunId = state.latestRunIds?.[state.activeProvider] || null;
    }
  }
  if ((state.activeRun?.id || null) !== prevActiveRunId) {
    state.subagentView = null;
  }

  renderAll();
}

// Apply a response from app_save_config / app_reload_models / app_pick_directory.
function applyConfigResponse(res) {
  if (typeof res?.revision === 'number') state.revision = res.revision;
  if (res?.activeProvider && PROVIDERS[res.activeProvider]) state.activeProvider = res.activeProvider;
  if (res?.config) state.config = res.config;
  if (Array.isArray(res?.availableModels)) state.availableModels = res.availableModels;
  if (Array.isArray(res?.skills)) state.skills = res.skills;
  if (res?.cliStatus && typeof res.cliStatus === 'object') {
    state.cliStatus = res.cliStatus;
  }
  if (res?.latestRunIds && typeof res.latestRunIds === 'object') {
    state.latestRunIds = {
      claude: res.latestRunIds.claude || null,
      codex: res.latestRunIds.codex || null,
    };
  }
  renderEngineChrome();
  renderControls();
  if (state.openPopover === 'slash') renderSlashList();
}

// ---------------------------------------------------------------------------
// Host theme + workspace synchronization (Sidecar preload.js)
// ---------------------------------------------------------------------------

const clamp01 = (n) => Math.min(1, Math.max(0, n));

// Parse any CSS color into perceived luminance (0..1) plus alpha (0..1).
// Supports rgb()/rgba(), oklch()/oklab(), color( ... ) and the ` / alpha` form;
// a missing alpha means fully opaque. Returns null when the value is unusable.
function probeCssColor(value) {
  let raw = String(value || '').trim();
  if (!raw) return null;
  if (raw === 'transparent') return { luma: 0, alpha: 0 };

  // Let the engine canonicalise named colors / hex before parsing.
  try {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:' + raw;
    document.documentElement.appendChild(probe);
    raw = getComputedStyle(probe).color || raw;
    probe.remove();
  } catch {
    // Parse the raw value directly.
  }
  if (raw === 'transparent') return { luma: 0, alpha: 0 };

  const open = raw.indexOf('(');
  const close = raw.lastIndexOf(')');
  if (open < 0 || close <= open) return null;

  const fn = raw.slice(0, open).trim().toLowerCase();
  const body = raw.slice(open + 1, close);
  const slash = body.indexOf('/');
  const alphaRaw = slash >= 0 ? body.slice(slash + 1) : '';
  const channelPart = slash >= 0 ? body.slice(0, slash) : body;
  let channels = channelPart.includes(',')
    ? channelPart.split(',').map((s) => s.trim()).filter(Boolean)
    : channelPart.trim().split(/\s+/).filter(Boolean);

  const parseAlpha = (token) => {
    if (token == null || token === '' || token === 'none') return 1;
    const n = Number.parseFloat(token);
    if (!Number.isFinite(n)) return 1;
    return clamp01(token.trim().endsWith('%') ? n / 100 : n);
  };

  // Legacy rgba() carries alpha as the 4th channel. color(...) never does:
  // its 4th token is the blue component and its alpha only comes from `/ a`.
  const legacyAlpha = (fn === 'rgb' || fn === 'rgba') && !alphaRaw && channels.length >= 4;
  const alpha = parseAlpha(legacyAlpha ? channels[3] : alphaRaw);
  if (legacyAlpha) channels = channels.slice(0, 3);

  if (fn === 'oklch' || fn === 'oklab') {
    const first = channels[0] || '';
    let l = Number.parseFloat(first);
    if (!Number.isFinite(l)) return null;
    if (first.endsWith('%')) l /= 100;
    return { luma: clamp01(l), alpha };
  }

  if (fn === 'color') {
    // color( <space> r g b [ / a ] ): channels[0] is the color space name.
    const comps = channels.slice(1, 4).map((token) => {
      const n = Number.parseFloat(token);
      if (!Number.isFinite(n)) return NaN;
      return token.endsWith('%') ? n / 100 : n;
    });
    if (comps.length < 3 || comps.some((n) => !Number.isFinite(n))) return null;
    const [r, g, b] = comps.map(clamp01);
    return { luma: 0.2126 * r + 0.7152 * g + 0.0722 * b, alpha };
  }

  if (fn === 'rgb' || fn === 'rgba') {
    const comps = channels.slice(0, 3).map((token) => {
      const n = Number.parseFloat(token);
      if (!Number.isFinite(n)) return NaN;
      return token.endsWith('%') ? (n / 100) * 255 : n;
    });
    if (comps.length < 3 || comps.some((n) => !Number.isFinite(n))) return null;
    const [r, g, b] = comps.map((n) => clamp01(n / 255));
    return { luma: 0.2126 * r + 0.7152 * g + 0.0722 * b, alpha };
  }

  return null;
}

function readHostVar(style, names) {
  for (const name of names) {
    const value = style.getPropertyValue(name).trim();
    if (value) return value;
  }
  return '';
}

function detectHostDark() {
  const rootStyle = getComputedStyle(document.documentElement);
  const isOpaque = (color) => Boolean(color) && color.alpha >= 0.15;

  // 1. A solid host background decides outright.
  const bg = probeCssColor(readHostVar(rootStyle, ['--background', '--color-background-primary']));
  if (isOpaque(bg)) return bg.luma < 0.45;

  // 2. Wallpaper mode: --background is transparent, so its RGB is black by
  //    default and carries no brightness signal. The card surface still does.
  const card = probeCssColor(rootStyle.getPropertyValue('--card').trim());
  if (isOpaque(card)) return card.luma < 0.45;

  // 3. Last host signal: text color is inverted relative to the surface.
  const fg = probeCssColor(readHostVar(rootStyle, ['--foreground', '--color-text-primary']));
  if (isOpaque(fg)) return fg.luma > 0.55;

  // 4. Nothing usable from the host — follow the OS preference.
  return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
}

let lastAppliedTheme = '';

function syncHostTheme() {
  const root = document.documentElement;

  const next = detectHostDark() ? 'dark' : 'light';
  if (root.getAttribute('data-theme') !== next) {
    root.setAttribute('data-theme', next);
  }
  // Pin the used color-scheme in the same tick as data-theme. Chromium paints an
  // opaque Canvas behind an iframe whose color-scheme differs from its host, so
  // this must never lag behind a host dark/light switch.
  if (root.style.colorScheme !== next) {
    root.style.colorScheme = next;
  }

  // The wallpaper host may zero out --border (borderGlow: 0); flag it so CSS
  // falls back to the theme hairline instead of losing every panel edge.
  const hostBorder = probeCssColor(getComputedStyle(root).getPropertyValue('--border').trim());
  if (!hostBorder || hostBorder.alpha < 0.05) {
    root.setAttribute('data-host-border-clear', 'true');
  } else {
    root.removeAttribute('data-host-border-clear');
  }

  if (lastAppliedTheme !== next) {
    lastAppliedTheme = next;
    effortSlider?.refreshColors?.();
    renderUltracodeState();
  }
}

let hostSyncInstalled = false;

function installHostSync() {
  if (hostSyncInstalled) {
    syncHostTheme();
    return;
  }
  hostSyncInstalled = true;
  // Direct browser open (no host iframe): restore the solid native surface.
  // Inside Antigravity the CSS keeps html/body/app-shell transparent instead.
  if (window.parent === window) {
    document.documentElement.setAttribute('data-standalone', 'true');
  }
  syncHostTheme();
  try {
    new MutationObserver(() => syncHostTheme()).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['style', 'class'],
    });
    if (document.head) {
      new MutationObserver(() => syncHostTheme()).observe(document.head, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }
  } catch {
    // ignore observer errors
  }
  window.matchMedia?.('(prefers-color-scheme: dark)')?.addEventListener?.('change', syncHostTheme);
  window.addEventListener('message', (event) => {
    if (event?.data?.type === 'theme-change') syncHostTheme();
  });
  if (typeof window.sidecar?.onThemeChange === 'function') {
    window.sidecar.onThemeChange(syncHostTheme);
  }

  const applyWorkspace = (uris) => {
    const seq = ++hostWorkspaceSyncSeq;
    applyHostWorkspaceUris(uris, seq, { notify: true });
  };
  if (typeof window.sidecar?.getWorkspaceUris === 'function') {
    const seq = ++hostWorkspaceSyncSeq;
    window.sidecar
      .getWorkspaceUris()
      .then((uris) => applyHostWorkspaceUris(uris, seq, { notify: true }))
      .catch(() => {});
  }
  if (typeof window.sidecar?.onWorkspaceChange === 'function') {
    window.sidecar.onWorkspaceChange(applyWorkspace);
  }
  window.addEventListener('focus', () => syncHostWorkspaceAndPoll());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') syncHostWorkspaceAndPoll();
  });
}

// Antigravity called open_panel / *_start_task on the MCP runner: switch the
// active engine and focus the requested run when the panel polls a new seq.
function consumeFocusRequest(focusRequest) {
  if (!focusRequest || typeof focusRequest.seq !== 'number') return false;
  if (focusRequest.seq <= (state.lastFocusSeq || 0)) return false;
  state.lastFocusSeq = focusRequest.seq;

  const provider = PROVIDERS[focusRequest.provider] ? focusRequest.provider : null;
  if (provider) state.activeProvider = provider;
  state.viewEpoch += 1;
  const runId = focusRequest.runId || null;
  state.isNewDraft = !runId;
  state.selectedRunId = runId;
  if (runId) {
    const known = [...(state.runs || []), ...(state.archivedRuns || []), ...(state.trashedRuns || [])].find(
      (r) => r.id === runId
    );
    if (known) state.activeRun = known;
  } else {
    state.activeRun = null;
  }
  renderAll();

  // Fetch the focused run's full event payload (the poll that carried the focus
  // request may have been built for the previous selection).
  callServer('app_get_state', runId ? { selectedRunId: runId } : {})
    .then((payload) => {
      if (!payload || payload.unchanged) return;
      state.isNewDraft = !runId;
      state.selectedRunId = runId;
      applyPayload(payload);
    })
    .catch(() => {});
  return true;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function updateLiveClock() {
  updateHistoryLiveDurations();
  const run = state.activeRun;
  if (!run || state.isNewDraft) {
    els.liveStatusPill.className = 'status-pill';
    els.liveStatusText.textContent = '空闲';
    return;
  }
  const dur = run.status === 'running' ? Date.now() - run.startedAt : run.durationMs;
  els.liveStatusPill.className = `status-pill ${run.status}`;
  let statusStr = '';
  if (run.status === 'running') {
    statusStr = `${run.liveStatus || '执行中'} · ${formatDuration(dur)}`;
  } else if (run.status === 'completed') {
    statusStr = `已完成 · ${formatDuration(dur)}`;
  } else if (run.status === 'stopped') {
    statusStr = `已停止 · ${formatDuration(dur)}`;
  } else {
    statusStr = `失败 · ${formatDuration(dur)}`;
  }
  els.liveStatusText.textContent = statusStr;
  els.liveStatusPill.title = statusStr;
}

// ---------------------------------------------------------------------------
// Local CLI detection status (Claude Code / Codex)
// ---------------------------------------------------------------------------

const CLI_SOURCE_LABELS = {
  env: '环境变量',
  native: '原生安装',
  path: 'PATH',
  desktop: 'Codex Desktop',
  npm: 'npm 全局',
  extension: '编辑器扩展',
  broken: '安装残缺',
  'not-found': '未找到',
};

function cliStatusFor(providerId = state.activeProvider) {
  return state.cliStatus?.[providerId] || null;
}

function cliSourceLabel(source) {
  return CLI_SOURCE_LABELS[source] || source || '';
}

function renderCliStatus() {
  const active = state.activeProvider;
  const current = cliStatusFor(active);
  const otherId = active === 'claude' ? 'codex' : 'claude';
  const other = cliStatusFor(otherId);
  const currentMissing = Boolean(current && !current.installed);
  const def = providerDef(active);

  // Header badge: amber warning only while the active engine's CLI is missing.
  if (els.engineBadge) {
    const nextDef = providerDef(otherId);
    els.engineBadge.classList.toggle('is-missing', currentMissing);
    if (currentMissing) {
      const bothMissing = Boolean(other && !other.installed);
      els.engineBadge.title = bothMissing
        ? `${def.label} 未安装`
        : `${def.label} 未安装，点击切换至 ${nextDef.label}`;
      els.engineBadge.setAttribute('aria-label', els.engineBadge.title);
    }
  }

  // Segmented control: compact "未安装" chip, path/source via title when installed.
  const applySegStatus = (id, node) => {
    const info = cliStatusFor(id);
    if (node) node.hidden = !(info && !info.installed);
    const btn = id === 'claude' ? els.btnEngineClaude : els.btnEngineCodex;
    if (!btn) return;
    if (!info) {
      btn.title = '';
    } else if (info.installed) {
      const src = info.source ? `（${cliSourceLabel(info.source)}）` : '';
      btn.title = `已安装${src}${info.executablePath ? `：${info.executablePath}` : ''}`;
    } else if (info.source === 'broken') {
      btn.title = `安装残缺（${info.brokenReason || '缺少平台二进制'}）· 重装命令：${info.installCommand || ''}@latest`;
    } else {
      btn.title = `未安装 · 安装命令：${info.installCommand || ''}`;
    }
  };
  applySegStatus('claude', els.engineClaudeStatus);
  applySegStatus('codex', els.engineCodexStatus);

  // Settings drawer detection row.
  if (els.cliStatusText) {
    if (!current) {
      els.cliStatusText.textContent = '正在检测本机 CLI…';
      els.cliStatusText.classList.remove('is-missing');
      els.cliStatusText.title = '';
    } else if (current.installed) {
      const src = current.source ? ` · ${cliSourceLabel(current.source)}` : '';
      els.cliStatusText.textContent = `本机 CLI：已安装${src}${current.executablePath ? ` · ${current.executablePath}` : ''}`;
      els.cliStatusText.classList.remove('is-missing');
      els.cliStatusText.title = current.executablePath || '';
    } else if (current.source === 'broken') {
      els.cliStatusText.textContent = `本机 CLI：${def.label} 安装残缺（${current.brokenReason || '缺少平台二进制'}）`;
      els.cliStatusText.classList.add('is-missing');
      els.cliStatusText.title = `${current.installCommand || ''}@latest`;
    } else {
      els.cliStatusText.textContent = other?.installed
        ? `本机 CLI：未检测到 ${def.label}（可切换至 ${providerLabel(otherId)}）`
        : `本机 CLI：未检测到 ${def.label}`;
      els.cliStatusText.classList.add('is-missing');
      els.cliStatusText.title = current.installCommand || '';
    }
  }
  if (els.btnCheckCli) els.btnCheckCli.disabled = state.checkingCli;

  // Main-area missing banner. Hidden entirely when the active engine is installed.
  const banner = els.cliMissingBanner;
  if (!banner) return;
  if (!currentMissing) {
    banner.style.display = 'none';
    return;
  }
  banner.style.display = 'flex';
  const bothMissing = Boolean(other && !other.installed);

  const isBroken = current.source === 'broken';
  if (els.cliMissingTitle) {
    els.cliMissingTitle.textContent = bothMissing
      ? '未检测到 Claude Code / Codex CLI'
      : isBroken
        ? `${def.label} CLI 安装残缺`
        : `未检测到 ${def.label} CLI`;
  }
  if (els.cliMissingDesc) {
    els.cliMissingDesc.textContent = isBroken
      ? `检测到本机 ${def.label} CLI 缺少平台原生二进制（${current.brokenReason || 'Missing optional dependency'}），且未发现可用的 Codex Desktop 或编辑器扩展备用程序。请运行下方命令重新安装后点击「重新检测」。`
      : active === 'codex'
        ? '请先安装 Codex CLI，也支持使用 Codex Desktop、VS Code / Antigravity / Cursor 中的 Codex 扩展，或通过 CODEX_BIN 环境变量指定可执行文件。安装后点击「重新检测」。'
        : '请先安装 Claude Code CLI（需要 Node.js 18+）。安装完成后点击「重新检测」，无需重启面板。';
  }
  if (els.cliMissingCommand) {
    els.cliMissingCommand.textContent = isBroken
      ? `${current.installCommand || ''}@latest`
      : current.installCommand || '';
  }
  if (els.btnSwitchOtherEngine) {
    const canSwitch = Boolean(other?.installed);
    els.btnSwitchOtherEngine.style.display = canSwitch ? '' : 'none';
    if (canSwitch) {
      els.btnSwitchOtherEngine.textContent = `切换至 ${providerLabel(otherId)}`;
      els.btnSwitchOtherEngine.dataset.target = otherId;
    }
  }
  if (els.btnRecheckCli) els.btnRecheckCli.disabled = state.checkingCli;
}

async function copyTextToClipboard(text) {
  const value = String(text || '');
  if (!value) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // fall through to the legacy path
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

async function checkCliStatus({ silent = false } = {}) {
  if (state.checkingCli) return null;
  state.checkingCli = true;
  renderCliStatus();
  try {
    const res = await callServer('app_check_cli_status', {});
    if (res?.cliStatus) state.cliStatus = res.cliStatus;
    applyConfigResponse(res || {});
    renderAll();
    if (!silent) {
      const active = cliStatusFor();
      if (active?.installed) {
        showToast(`已检测到 ${providerLabel()} CLI`);
      } else {
        showToast(`仍未检测到 ${providerLabel()} CLI，请确认安装后重试`);
      }
    }
    return res;
  } catch (err) {
    if (!silent) showToast('重新检测失败: ' + (err?.message || err));
    return null;
  } finally {
    state.checkingCli = false;
    renderCliStatus();
  }
}

// Engine chrome: accent theme, badge, segmented control, effort title and placeholder.
function renderEngineChrome() {
  const def = providerDef();
  document.body.dataset.provider = def.id;
  if (els.engineBadge) {
    const nextDef = def.id === 'claude' ? PROVIDERS.codex : PROVIDERS.claude;
    els.engineBadge.dataset.provider = def.id;
    els.engineBadgeText.textContent = def.shortLabel;
    els.engineBadge.disabled = state.switchingProvider;
    els.engineBadge.title = `点击切换至 ${nextDef.label}`;
    els.engineBadge.setAttribute('aria-label', `当前引擎 ${def.label}，点击切换至 ${nextDef.label}`);
  }
  if (els.btnEngineClaude) els.btnEngineClaude.classList.toggle('active', def.id === 'claude');
  if (els.btnEngineCodex) els.btnEngineCodex.classList.toggle('active', def.id === 'codex');
  if (els.btnEngineClaude) els.btnEngineClaude.disabled = state.switchingProvider;
  if (els.btnEngineCodex) els.btnEngineCodex.disabled = state.switchingProvider;
  if (els.effortTitleText) els.effortTitleText.textContent = def.effortTitle;
  if (els.promptInput) els.promptInput.placeholder = def.placeholder;
  state.slashPrefix = def.slashPrefix;
  effortSlider.setTheme(def.id);
  syncPromptHighlight();
  renderCliStatus();
}

function syncSendBtnState() {
  const sendBtn = document.getElementById('btnSend');
  if (sendBtn) {
    const hasContent = els.promptInput.value.trim().length > 0 || state.attachments.length > 0;
    sendBtn.classList.toggle('ready', hasContent && state.uploadingCount === 0);
  }
}

function formatFileSize(bytes) {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function getEffectiveCwd() {
  return state.config.effectiveCwd || state.config.defaultCwd || '';
}

function getExplicitCwdArg() {
  return state.config.followConversationCwd === false ? state.config.defaultCwd : undefined;
}

function renderCwdSettings() {
  const cfg = state.config;
  const follow = cfg.followConversationCwd !== false;
  els.chkFollowCwd.checked = follow;
  if (document.activeElement !== els.cwdInput) {
    els.cwdInput.value = getEffectiveCwd();
  }
  if (!follow) {
    els.cwdStatusHint.textContent = '已固定目录（点右侧图标浏览文件夹，或修改后回车自动生效）';
    els.cwdStatusHint.classList.remove('following');
  } else if (cfg.cwdSource === 'conversation') {
    els.cwdStatusHint.textContent = '已跟随当前 Antigravity 对话目录（点右侧图标可改选指定文件夹）';
    els.cwdStatusHint.classList.add('following');
  } else if (cfg.cwdSource === 'sidecar-workspace') {
    els.cwdStatusHint.textContent = '已跟随当前 Antigravity 工作区目录（点右侧图标可改选指定文件夹）';
    els.cwdStatusHint.classList.add('following');
  } else if (cfg.cwdSource === 'latest-conversation') {
    els.cwdStatusHint.textContent = '已跟随最近活跃对话目录（全局面板视图）';
    els.cwdStatusHint.classList.add('following');
  } else {
    els.cwdStatusHint.textContent = '暂未捕获当前对话目录（发消息后自动同步，或点右侧图标选择）';
    els.cwdStatusHint.classList.remove('following');
  }
  els.btnPickCwd.disabled = state.pickingCwd;
}

function renderWaitTimeout() {
  if (document.activeElement !== els.waitTimeoutInput) {
    els.waitTimeoutInput.value = String(state.config.waitTimeoutSec ?? 45);
  }
}

function renderArchivedCountBadge() {
  const count = groupRunsIntoThreads(state.archivedRuns, { sortByArchivedAt: true }).length;
  if (els.archivedCountBadge) {
    els.archivedCountBadge.textContent = String(count);
    els.archivedCountBadge.classList.toggle('has-items', count > 0);
  }
  if (els.archiveViewTitle) {
    els.archiveViewTitle.textContent = count > 0 ? `已归档对话 (${count})` : '已归档对话';
  }
}

function renderTrashCountBadge() {
  const count = groupRunsIntoThreads(state.trashedRuns, { sortByTrashedAt: true }).length;
  if (els.trashCountBadge) {
    els.trashCountBadge.textContent = String(count);
    els.trashCountBadge.classList.toggle('has-items', count > 0);
  }
  if (els.trashViewTitle) {
    els.trashViewTitle.textContent = count > 0 ? `回收站 (${count})` : '回收站';
  }
  if (els.btnEmptyTrash) {
    els.btnEmptyTrash.style.display = count > 0 ? 'inline-flex' : 'none';
    els.btnEmptyTrash.textContent =
      state.emptyTrashConfirmUntil > Date.now() ? '确认清空？' : '清空';
    els.btnEmptyTrash.classList.toggle('confirm', state.emptyTrashConfirmUntil > Date.now());
  }
}

function resetSettingsMainScroll() {
  const mainScroll = els.settingsDrawer?.querySelector('#settingsMainView .extra-section');
  if (mainScroll) mainScroll.scrollTop = 0;
}

function renderSettingsDrawer() {
  if (!state.settingsOpen) {
    state.settingsView = 'main';
    if (els.archivedList) delete els.archivedList.dataset.renderSig;
    if (els.trashList) delete els.trashList.dataset.renderSig;
    state.emptyTrashConfirmUntil = 0;
    clearTimeout(state.emptyTrashConfirmTimer);
    state.emptyTrashConfirmTimer = null;
  }
  els.settingsDrawer.dataset.view = state.settingsView;
  els.settingsDrawer.classList.toggle('open', state.settingsOpen);
  els.btnSettings.classList.toggle('active', state.settingsOpen);
  renderArchivedCountBadge();
  renderTrashCountBadge();
  if (state.settingsOpen) {
    renderCwdSettings();
    renderWaitTimeout();
    renderEngineChrome();
    renderUpdateSection();
    if (state.settingsView === 'archive') {
      renderArchivedList();
    }
    if (state.settingsView === 'trash') {
      renderTrashList();
    }
  }
}

// ---- Plugin / MCP service management (settings drawer) ----

function isUiOutdated(s) {
  return Boolean(s && state.uiMtimeAtLoad && s.uiMtime && s.uiMtime !== state.uiMtimeAtLoad);
}

const DEFAULT_GITHUB_URL = 'https://github.com/wdnmd123-zzz/agy-claude-codex';
const AUTO_UPDATE_CHECK_TTL_MS = 15 * 60 * 1000;

function isNotifyUpdatesEnabled() {
  return state.config?.notifyUpdates !== false;
}

async function openGithubUrl(targetUrl) {
  const url =
    (typeof targetUrl === 'string' && targetUrl.trim()) ||
    state.pluginStatus?.githubUrl ||
    state.updateInfo?.githubUrl ||
    DEFAULT_GITHUB_URL;
  try {
    await callServer('app_open_external_url', { url });
    showToast('已在浏览器中打开 GitHub');
  } catch (err) {
    try {
      const opened = window.open(url, '_blank', 'noopener,noreferrer');
      if (opened) {
        showToast('已在浏览器中打开 GitHub');
        return;
      }
    } catch {
      // ignore
    }
    showToast('打开 GitHub 失败: ' + (err?.message || err));
  }
}

function renderUpdateSection() {
  const s = state.pluginStatus;
  const info = state.updateInfo;
  const githubUrl = s?.githubUrl || info?.githubUrl || DEFAULT_GITHUB_URL;
  const notifyEnabled = isNotifyUpdatesEnabled();
  const hasUpdate = Boolean(info?.hasUpdate);

  if (els.btnOpenGithub) {
    els.btnOpenGithub.title = `打开 GitHub 仓库 (${githubUrl.replace(/^https?:\/\//, '')})`;
  }
  if (els.chkNotifyUpdate) {
    els.chkNotifyUpdate.checked = notifyEnabled;
  }
  if (els.btnSettings) {
    els.btnSettings.classList.toggle('has-update-dot', notifyEnabled && hasUpdate);
  }

  const hardBusy = state.pluginBusy || state.updateApplying;
  const checkBusy = hardBusy || (state.updateChecking && !state.updateCheckingSilent);
  if (els.btnPluginRefresh) els.btnPluginRefresh.disabled = hardBusy;
  if (els.btnCheckUpdate) {
    els.btnCheckUpdate.disabled = checkBusy;
    els.btnCheckUpdate.textContent =
      state.updateChecking && !state.updateCheckingSilent ? '检查中…' : '检查更新';
  }
  if (els.btnApplyUpdate) {
    const showUpdateBtn = state.updateApplying || hasUpdate;
    els.btnApplyUpdate.style.display = showUpdateBtn ? '' : 'none';
    els.btnApplyUpdate.disabled = checkBusy || Boolean(info?.dirty);
    els.btnApplyUpdate.textContent = state.updateApplying ? '更新中…' : '↑ 立即更新';
    els.btnApplyUpdate.title = info?.dirty
      ? 'Git 工作区有未提交改动，暂不可自动更新'
      : '从 GitHub Release 下载最新版本并自动重启插件';
  }
}

function renderPluginStatus() {
  const s = state.pluginStatus;
  if (!s) {
    els.pluginStatusLine.textContent = '服务状态未知（可能正在重启）';
  } else {
    const up = formatDuration(Date.now() - s.startedAt);
    const verText = s.version ? `v${escapeHtml(s.version)}` : '';
    const shaText = s.localShortCommit ? ` (${escapeHtml(s.localShortCommit)})` : '';
    const verSuffix = verText || shaText ? ` · ${verText}${shaText}` : '';
    const parts = [`运行中${verSuffix} · PID ${s.pid} · 已运行 ${up}`];
    if (s.activeRuns > 0) parts.push(`${s.activeRuns} 个任务运行中`);
    let html = parts.join(' · ');
    const uiOutdated = isUiOutdated(s);
    if (s.serverCodeChanged) {
      html += `<br><span class="warn">磁盘上的服务代码已更新，点“刷新插件”即可重启应用</span>`;
      if (!s.canHostRestart) {
        html += `<br>服务无法自行重启：点“刷新插件”后会请 Antigravity 在对话里代为重启`;
      }
    } else if (uiOutdated) {
      html += `<br><span class="warn">磁盘上的界面文件已更新，点“刷新插件”即可热更新</span>`;
    }
    els.pluginStatusLine.innerHTML = html;
  }
  renderUpdateSection();
}

async function loadPluginStatus() {
  try {
    const res = await callServer('app_get_plugin_status');
    state.pluginStatus = res?.status || null;
    if (state.pluginStatus && !state.uiMtimeAtLoad) state.uiMtimeAtLoad = state.pluginStatus.uiMtime || 0;
    if (state.pluginStatus?.lastUpdateCheck && !state.updateInfo) {
      state.updateInfo = state.pluginStatus.lastUpdateCheck;
      if (state.updateInfo.checkedAt) {
        state.lastAutoUpdateCheckAt = Math.max(state.lastAutoUpdateCheckAt, state.updateInfo.checkedAt);
      }
    }
  } catch {
    state.pluginStatus = null;
  }
  renderPluginStatus();
}

async function checkPluginUpdate({ silent = false } = {}) {
  if (state.updateApplying || state.pluginBusy) return;
  if (state.updateChecking) {
    if (!silent && state.updateCheckingSilent) {
      state.updateCheckingSilent = false;
      renderUpdateSection();
    }
    return;
  }
  state.updateChecking = true;
  state.updateCheckingSilent = Boolean(silent);
  renderUpdateSection();
  try {
    const res = await callServer('app_check_plugin_update', {}, { timeout: 25000 });
    state.updateInfo = res?.update || null;
    if (res?.status) state.pluginStatus = res.status;
    state.lastAutoUpdateCheckAt = Date.now();
    const info = state.updateInfo;
    if (!state.updateCheckingSilent && info) {
      const remoteVerLabel = info.remoteVersion ? ` v${info.remoteVersion}` : '';
      if (info.hasUpdate) {
        showToast(
          info.dirty
            ? `发现新版本${remoteVerLabel}，但当前 Git 工作区有未提交改动`
            : `发现新版本${remoteVerLabel}，点击「立即更新」即可升级`
        );
      } else if (info.status === 'ahead') {
        showToast('当前本地版本领先最新 Release');
      } else {
        showToast('当前已是最新版本');
      }
    } else if (
      state.updateCheckingSilent &&
      info?.hasUpdate &&
      isNotifyUpdatesEnabled() &&
      info.releaseKey &&
      info.releaseKey !== state.notifiedReleaseKey
    ) {
      state.notifiedReleaseKey = info.releaseKey;
      const remoteVerLabel = info.remoteVersion ? ` v${info.remoteVersion}` : '';
      showToast(`发现插件新版本${remoteVerLabel}，可在 ⚙ 设置中更新`);
    }
  } catch (err) {
    if (!state.updateCheckingSilent) {
      showToast(err?.message || String(err));
    }
  } finally {
    state.updateChecking = false;
    state.updateCheckingSilent = false;
    renderPluginStatus();
  }
}

async function applyPluginUpdate() {
  if (state.updateApplying || state.updateChecking || state.pluginBusy) return;
  const before = state.pluginStatus;
  if (before?.activeRuns > 0 && Date.now() > state.updateConfirmUntil) {
    state.updateConfirmUntil = Date.now() + 6000;
    showToast(`有 ${before.activeRuns} 个任务运行中，更新并重启会中断它们；6 秒内再点一次确认`);
    return;
  }
  state.updateConfirmUntil = 0;
  state.updateApplying = true;
  renderUpdateSection();
  showToast('正在从 GitHub Release 下载更新…');

  try {
    const oldPid = before?.pid ?? null;
    const res = await callServer('app_apply_plugin_update', {}, { timeout: 120000 });
    if (res?.status) state.pluginStatus = res.status;

    if (res?.alreadyUpToDate && !res?.requiresRestart) {
      state.updateApplying = false;
      if (res?.status?.lastUpdateCheck) {
        state.updateInfo = res.status.lastUpdateCheck;
      }
      renderPluginStatus();
      showToast('当前已是最新版本');
      return;
    }

    showToast('更新完成，正在重启插件服务…');
    const restarted = await waitForSidecarHealth(oldPid, 25000);
    if (!restarted) {
      showToast('更新已写入，正在刷新界面…');
    }
    window.location.reload();
  } catch (err) {
    state.updateApplying = false;
    renderPluginStatus();
    showToast(err?.message || String(err));
  }
}

// Poll the local sidecar /api/health until the restarted process answers with
// a new PID (Antigravity relaunches it per restart_policy: "always").
async function waitForSidecarHealth(oldPid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const res = await remoteFetch()('/api/health', { method: 'GET' });
      if (!res.ok) continue;
      const health = await res.json();
      if (health?.ok && health.pid && health.pid !== oldPid) {
        return true;
      }
    } catch {
      // sidecar is restarting; keep waiting
    }
  }
  return false;
}

async function refreshPlugin() {
  if (state.pluginBusy) return;
  const before = state.pluginStatus;
  if (before?.activeRuns > 0 && Date.now() > state.pluginConfirmUntil) {
    state.pluginConfirmUntil = Date.now() + 6000;
    showToast(`有 ${before.activeRuns} 个任务运行中，重启会中断它们；6 秒内再点一次确认`);
    return;
  }
  state.pluginConfirmUntil = 0;
  state.pluginBusy = true;
  els.btnPluginRefresh.textContent = '刷新中…';
  renderPluginStatus();
  try {
    // UI-only change: the page is served from disk by the sidecar, so a plain
    // location.reload() is enough (and takes milliseconds).
    if (!before?.serverCodeChanged) {
      showToast('正在刷新界面…');
      window.location.reload();
      return;
    }

    // Backend changed: ask the sidecar to refresh models and relaunch itself;
    // Antigravity's restart_policy then starts the new server process.
    showToast('正在重启本机 Sidecar 服务…');
    els.btnPluginRefresh.textContent = '重启中…';
    const oldPid = before?.pid ?? null;
    await callServer('app_reload_plugin', { restartServer: true }).catch(() => null);
    const restarted = await waitForSidecarHealth(oldPid, 25000);
    if (!restarted) {
      showToast('未检测到服务重启，正在刷新界面…');
    }
    window.location.reload();
  } catch (err) {
    showToast('刷新失败: ' + (err?.message || err));
    state.pluginBusy = false;
    els.btnPluginRefresh.textContent = '↻ 刷新插件';
    renderPluginStatus();
  }
}

els.btnPluginRefresh.addEventListener('click', (e) => {
  e.stopPropagation();
  refreshPlugin();
});

els.btnOpenGithub?.addEventListener('click', (e) => {
  e.stopPropagation();
  openGithubUrl();
});

els.btnCheckUpdate?.addEventListener('click', (e) => {
  e.stopPropagation();
  checkPluginUpdate({ silent: false });
});

els.btnApplyUpdate?.addEventListener('click', (e) => {
  e.stopPropagation();
  applyPluginUpdate();
});

els.chkNotifyUpdate?.addEventListener('change', async (e) => {
  e.stopPropagation();
  const enabled = Boolean(els.chkNotifyUpdate.checked);
  try {
    await updateConfig({ notifyUpdates: enabled });
    renderUpdateSection();
    showToast(enabled ? '已开启新版本更新提示' : '已关闭新版本更新提示');
    if (enabled && Date.now() - state.lastAutoUpdateCheckAt > AUTO_UPDATE_CHECK_TTL_MS) {
      checkPluginUpdate({ silent: true });
    }
  } catch (err) {
    els.chkNotifyUpdate.checked = !enabled;
    showToast('保存设置失败: ' + (err?.message || err));
  }
});

function renderAttachments() {
  const list = state.attachments;
  els.composerAttachments.classList.toggle('has-items', list.length > 0);
  els.composerAttachments.innerHTML = '';
  for (const att of list) {
    const chip = document.createElement('span');
    chip.className = `att-chip ${att.kind === 'upload' ? 'upload' : 'context'}`;
    chip.title = att.path || att.name;

    let leadHtml = '';
    if (att.kind === 'upload' && att.previewUrl) {
      leadHtml = `<img class="att-thumb" src="${att.previewUrl}" alt="" />`;
    } else if (att.kind === 'upload') {
      leadHtml = `<span style="flex-shrink:0;">${att.isImage ? '🖼️' : '📎'}</span>`;
    } else {
      leadHtml = `<span style="flex-shrink:0;">${att.isDir ? '📁' : att.isImage ? '🖼️' : '📄'}</span>`;
    }
    const label = att.kind === 'context' ? att.relPath || att.name : att.name;
    const sizeText = att.kind === 'upload' && att.size ? ` (${formatFileSize(att.size)})` : '';

    chip.innerHTML = `
      ${leadHtml}
      <span class="att-name">${escapeHtml(label)}${escapeHtml(sizeText)}</span>
      <button class="att-remove" type="button" title="移除" aria-label="移除">×</button>
    `;
    chip.querySelector('.att-remove').addEventListener('click', (e) => {
      e.stopPropagation();
      removeAttachment(att.id);
    });
    els.composerAttachments.appendChild(chip);
  }
  syncSendBtnState();
}

function removeAttachment(id) {
  const idx = state.attachments.findIndex((a) => a.id === id);
  if (idx === -1) return;
  const [removed] = state.attachments.splice(idx, 1);
  renderAttachments();
  if (state.openPopover === 'context') {
    renderContextList();
  }
  if (removed?.kind === 'upload' && removed.path) {
    callServer('app_delete_upload', { path: removed.path }).catch(() => {});
  }
}

function updateHistoryRunningBadge() {
  if (!els.btnHistory) return;
  const runningCount = groupRunsIntoThreads(state.runs).filter((t) => t.isRunning).length;
  els.btnHistory.classList.toggle('has-running', runningCount > 0);
  els.btnHistory.title =
    runningCount > 0 ? `历史任务（${runningCount} 个运行中）` : '历史任务';
  els.btnHistory.setAttribute('aria-label', els.btnHistory.title);
}

function contextUsageLevel(ratio) {
  if (ratio >= 0.85) return 'danger';
  if (ratio >= 0.7) return 'warn';
  return 'normal';
}

function formatSharePct(tokens, windowTokens) {
  if (!windowTokens || tokens <= 0) return '0%';
  const raw = (tokens / windowTokens) * 100;
  if (raw > 0 && raw < 1) return '<1%';
  return `${Math.round(raw)}%`;
}

function setContextSegment(el, pct, tokens) {
  if (!el) return;
  if (tokens > 0 && pct > 0) {
    el.style.display = 'block';
    el.style.width = `${pct.toFixed(2)}%`;
  } else {
    el.style.display = 'none';
    el.style.width = '0%';
  }
}

// Render the composer's context capsule (agy-capsule style: db icon + % + tok/s) and sync popover.
function renderContextUsage() {
  const btn = els.btnContextUsage;
  if (!btn) return;
  const cu = getActiveContextUsage();
  const used = Math.max(0, Number(cu?.usedTokens) || 0);
  const contextWindow = Math.max(0, Number(cu?.contextWindow) || 0);
  const rawRate = cu?.tokensPerSec;
  const rate = rawRate === null || rawRate === undefined || !Number.isFinite(Number(rawRate))
    ? null
    : Number(rawRate);
  const hasData = Boolean(cu) && (used > 0 || rate !== null);

  btn.classList.toggle('is-empty', !hasData);
  btn.classList.remove('level-normal', 'level-warn', 'level-danger');

  if (!hasData) {
    if (state.openPopover === 'usage') closePopovers();
    els.contextPercentText.textContent = '--%';
    els.contextRateText.textContent = '';
    els.contextRateWrap.classList.add('is-empty');
    els.contextRateWrap.classList.remove('is-streaming');
    delete els.contextRateWrap.dataset.tier;
    btn.title = '上下文用量';
    btn.setAttribute('aria-label', btn.title);
    renderContextUsagePopover(null, null);
    return;
  }

  const ratio = contextWindow > 0 ? Math.min(1, used / contextWindow) : 0;
  const percent = contextWindow > 0 ? Math.round((used / contextWindow) * 100) : 0;
  const level = contextUsageLevel(ratio);
  btn.classList.add(`level-${level}`);

  els.contextPercentText.textContent =
    used > 0 && contextWindow > 0
      ? `${percent}%`
      : used > 0
        ? formatTokenCount(used)
        : '--%';

  const activeRun = !state.isNewDraft ? state.activeRun : null;
  const streaming = Boolean(cu.rateEstimated) || activeRun?.status === 'running';
  if (rate !== null) {
    els.contextRateText.textContent = rate.toFixed(1);
    els.contextRateWrap.classList.remove('is-empty');
    els.contextRateWrap.classList.toggle('is-streaming', streaming);
    els.contextRateWrap.dataset.tier = rate >= 25 ? 'green' : rate >= 10 ? 'yellow' : 'red';
  } else {
    els.contextRateText.textContent = '';
    els.contextRateWrap.classList.add('is-empty');
    els.contextRateWrap.classList.remove('is-streaming');
    delete els.contextRateWrap.dataset.tier;
  }

  const titleParts = [used > 0 && contextWindow > 0 ? `上下文 ${percent}%` : '上下文用量'];
  if (contextWindow > 0 && used > 0) {
    titleParts.push(`${formatTokenCount(used)} / ${formatTokenCount(contextWindow)}`);
  }
  if (rate !== null) titleParts.push(`${rate.toFixed(1)} tok/s`);
  btn.title = titleParts.join(' · ');
  btn.setAttribute('aria-label', btn.title);

  renderContextUsagePopover(cu, { used, contextWindow, ratio, percent, rate, level });
}

function renderContextUsagePopover(cu, info) {
  if (!els.contextUsagePopover) return;
  const providerId =
    state.activeRun?.provider || getActiveThread()?.provider || state.activeProvider || 'claude';

  if (!cu || !info) {
    els.cuCacheLabel.textContent = '上下文用量';
    els.cuCachePct.textContent = '';
    els.cuCacheCheck.classList.remove('is-visible');
    els.cuModelName.textContent = '';
    els.cuPercent.textContent = '0%';
    els.cuPercent.classList.remove('level-warn', 'level-danger');
    els.cuUsedTotal.textContent = '— / —';
    setContextSegment(els.cuSegCacheRead, 0, 0);
    setContextSegment(els.cuSegInput, 0, 0);
    setContextSegment(els.cuSegCacheCreate, 0, 0);
    setContextSegment(els.cuSegOutput, 0, 0);
    els.cuCompactMark.style.display = 'none';
    els.cuCompactHint.style.display = 'none';
    els.cuRateValue.textContent = '—';
    els.cuRateBadge.classList.remove('is-visible');
    els.cuInputPct.textContent = '0%';
    els.cuInputTokens.textContent = '—';
    els.cuCacheReadPct.textContent = '0%';
    els.cuCacheReadTokens.textContent = '—';
    els.cuCacheCreateRow.style.display = providerId === 'claude' ? '' : 'none';
    els.cuCacheCreatePct.textContent = '0%';
    els.cuCacheCreateTokens.textContent = '—';
    els.cuOutputNote.textContent = '';
    els.cuOutputTokens.textContent = '—';
    if (els.cuActions) els.cuActions.style.display = providerId === 'claude' ? '' : 'none';
    return;
  }

  const { used, contextWindow, percent, rate, level } = info;
  const inputTokens = Math.max(0, Number(cu.inputTokens) || 0);
  const cacheReadTokens = Math.max(0, Number(cu.cacheReadTokens) || 0);
  const cacheCreationTokens = Math.max(0, Number(cu.cacheCreationTokens) || 0);
  const outputTokens = Math.max(0, Number(cu.outputTokens) || 0);
  const totalOutputTokens = Math.max(0, Number(cu.totalOutputTokens) || 0);

  const promptTotal = inputTokens + cacheReadTokens + cacheCreationTokens;
  if (promptTotal > 0) {
    const cacheHitPct = Math.round((cacheReadTokens / promptTotal) * 100);
    els.cuCacheLabel.textContent = '缓存';
    els.cuCachePct.textContent = `${cacheHitPct}%`;
    els.cuCacheCheck.classList.toggle('is-visible', cacheHitPct >= 50);
  } else {
    els.cuCacheLabel.textContent = '上下文用量';
    els.cuCachePct.textContent = '';
    els.cuCacheCheck.classList.remove('is-visible');
  }

  const modelName = cu.model || state.config.model || providerDef().shortLabel;
  els.cuModelName.textContent = modelName;
  els.cuModelName.title = modelName;

  els.cuPercent.textContent = `${percent}%`;
  els.cuPercent.classList.toggle('level-warn', level === 'warn');
  els.cuPercent.classList.toggle('level-danger', level === 'danger');

  els.cuUsedTotal.textContent =
    contextWindow > 0 ? `${formatTokenCount(used)} / ${formatTokenCount(contextWindow)}` : formatTokenCount(used);

  // Segmented context bar (proportional to contextWindow; falls back to `used` if breakdown is empty)
  const fallbackInput = promptTotal === 0 && used > 0 ? used : inputTokens;
  if (contextWindow > 0) {
    const rawCacheRead = (cacheReadTokens / contextWindow) * 100;
    const rawInput = (fallbackInput / contextWindow) * 100;
    const rawCacheCreate = (cacheCreationTokens / contextWindow) * 100;
    const rawOutput = (outputTokens / contextWindow) * 100;
    const totalPct = rawCacheRead + rawInput + rawCacheCreate + rawOutput;
    const scale = totalPct > 100 ? 100 / totalPct : 1;
    setContextSegment(els.cuSegCacheRead, rawCacheRead * scale, cacheReadTokens);
    setContextSegment(els.cuSegInput, rawInput * scale, fallbackInput);
    setContextSegment(els.cuSegCacheCreate, rawCacheCreate * scale, cacheCreationTokens);
    setContextSegment(els.cuSegOutput, rawOutput * scale, outputTokens);
  } else {
    setContextSegment(els.cuSegCacheRead, 0, 0);
    setContextSegment(els.cuSegInput, 0, 0);
    setContextSegment(els.cuSegCacheCreate, 0, 0);
    setContextSegment(els.cuSegOutput, 0, 0);
  }

  const compact = Math.max(0, Number(cu.autoCompactWindow) || 0);
  const showCompact = compact > 0 && contextWindow > 0 && compact < contextWindow;
  if (showCompact) {
    const compactRatio = Math.min(1, Math.max(0, compact / contextWindow));
    els.cuCompactMark.style.display = 'block';
    els.cuCompactMark.style.left = `${compactRatio * 100}%`;
    els.cuCompactHint.style.display = 'block';
    els.cuCompactHint.textContent = `自动压缩阈值 ${formatTokenCount(compact)} (${Math.round(
      compactRatio * 100
    )}%)`;
    els.cuCompactHint.classList.toggle('is-near', used >= compact * 0.9);
  } else {
    els.cuCompactMark.style.display = 'none';
    els.cuCompactHint.style.display = 'none';
    els.cuCompactHint.classList.remove('is-near');
  }

  els.cuCacheReadPct.textContent = formatSharePct(cacheReadTokens, contextWindow);
  els.cuCacheReadTokens.textContent = formatTokenCount(cacheReadTokens);
  els.cuInputPct.textContent = formatSharePct(fallbackInput, contextWindow);
  els.cuInputTokens.textContent = formatTokenCount(fallbackInput);

  const showCacheCreation = providerId === 'claude' || cacheCreationTokens > 0;
  els.cuCacheCreateRow.style.display = showCacheCreation ? '' : 'none';
  els.cuCacheCreatePct.textContent = formatSharePct(cacheCreationTokens, contextWindow);
  els.cuCacheCreateTokens.textContent = formatTokenCount(cacheCreationTokens);

  els.cuOutputTokens.textContent = formatTokenCount(outputTokens);
  if (totalOutputTokens > outputTokens) {
    els.cuOutputNote.textContent = `累计 ${formatTokenCount(totalOutputTokens)}`;
  } else if (contextWindow > 0 && outputTokens > 0) {
    els.cuOutputNote.textContent = formatSharePct(outputTokens, contextWindow);
  } else {
    els.cuOutputNote.textContent = '';
  }

  els.cuRateValue.textContent = rate !== null ? `${rate.toFixed(1)} tok/s` : '—';
  els.cuRateBadge.classList.toggle('is-visible', Boolean(cu.rateEstimated) && rate !== null);

  if (els.cuActions) els.cuActions.style.display = providerId === 'claude' ? '' : 'none';
}

function fillCompactPrompt() {
  closePopovers();
  applyPromptHistoryText('/compact ');
  syncPromptHighlight();
  els.promptInput.focus();
}

function renderControls() {
  const cfg = state.config;
  const def = providerDef();
  renderEngineChrome();
  updateHistoryRunningBadge();

  els.selectedModelText.textContent = cfg.model || '选择模型';
  renderUltracodeState();
  const m = modeInfo(cfg.permissionMode);
  els.selectedModeIcon.innerHTML = def.modeSvgs[m.id] || def.modeSvgs[def.modes[0].id];
  els.selectedModeText.textContent = m.shortLabel || m.label;
  els.btnModePicker.title = `权限模式: ${m.label}`;
  renderCwdSettings();
  els.runCount.textContent = String(groupRunsIntoThreads(state.runs).length);

  // Model Popover list
  els.modelList.innerHTML = '';
  for (const item of state.availableModels) {
    const div = document.createElement('div');
    div.className = 'popover-item' + (item.model === cfg.model ? ' selected' : '');
    div.innerHTML = `
      <div style="min-width:0;flex:1;">
        <div class="popover-item-title">${escapeHtml(item.model)}</div>
        <div class="popover-item-desc">${escapeHtml(item.label)}${item.description ? ' · ' + escapeHtml(item.description) : ''}</div>
      </div>
      ${item.model === cfg.model ? '<span class="check-mark">✓</span>' : ''}
    `;
    div.addEventListener('click', async () => {
      const patch = { model: item.model };
      if (state.activeProvider === 'codex' && state.config.effort === 'persistent') {
        if (modelSupportsPersistent(item)) {
          effortSlider.setLevels(
            levelsForModel(item),
            resolveCodexSliderFallback(item),
            item.suggestedEffort
          );
          effortSlider.setOverride({ id: 'persistent', label: effortLabel('persistent', 'codex') });
        } else {
          effortSlider.setOverride(null);
          const chosen = effortSlider.setLevels(
            levelsForModel(item),
            resolveCodexSliderFallback(item),
            item.suggestedEffort
          );
          if (chosen && chosen !== state.config.effort) {
            state.config.effort = chosen;
            state.lastCodexSliderEffort = chosen;
            patch.effort = chosen;
          }
        }
      } else {
        effortSlider.setOverride(null);
        const chosen = effortSlider.setLevels(
          levelsForModel(item),
          state.config.effort,
          item.suggestedEffort
        );
        if (state.activeProvider === 'codex' && chosen && chosen !== 'persistent') {
          state.lastCodexSliderEffort = chosen;
        }
        if (chosen && chosen !== state.config.effort) {
          state.config.effort = chosen;
          patch.effort = chosen;
        }
      }
      await updateConfig(patch);
      closePopovers();
      showToast(
        patch.effort
          ? `已切换模型: ${item.model} · ${def.effortTitle}: ${effortLabel(patch.effort)}`
          : `已切换模型: ${item.model}`
      );
    });
    els.modelList.appendChild(div);
  }

  // Animated Effort Slider (theme + levels follow the active engine/model)
  syncEffortLevels();

  // Permission Mode list (per engine)
  els.modeList.innerHTML = '';
  for (const mode of def.modes) {
    const div = document.createElement('div');
    div.className = 'popover-item' + (mode.id === cfg.permissionMode ? ' selected' : '');
    div.innerHTML = `
      <div style="min-width:0;flex:1;">
        <div class="popover-item-title">${mode.icon} ${escapeHtml(mode.label)}</div>
        <div class="popover-item-desc">${escapeHtml(mode.desc)}</div>
      </div>
      ${mode.id === cfg.permissionMode ? '<span class="check-mark">✓</span>' : ''}
    `;
    div.addEventListener('click', async () => {
      if (
        state.activeProvider === 'codex' &&
        state.config.effort === 'ultra' &&
        CODEX_FULL_ACCESS_MODES.has(mode.id) &&
        !CODEX_FULL_ACCESS_MODES.has(cfg.permissionMode)
      ) {
        openUltraFullAccessModal({
          source: 'mode',
          prevEffort: cfg.effort,
          targetEffort: 'ultra',
          prevMode: cfg.permissionMode,
          targetMode: mode.id,
        });
        return;
      }
      await updateConfig({ permissionMode: mode.id });
      closePopovers();
      showToast(`权限模式: ${mode.label}`);
    });
    els.modeList.appendChild(div);
  }

  // Resume toggle & Send/Stop button
  const run = !state.isNewDraft ? state.activeRun : null;
  if (run && run.sessionId && run.status !== 'running') {
    els.resumeWrap.style.display = 'inline-flex';
    els.resumeLabel.textContent = `续聊当前会话 (${run.sessionId.slice(0, 8)})`;
  } else {
    els.resumeWrap.style.display = 'none';
  }

  if (run && run.status === 'running') {
    els.actionBtnWrap.innerHTML = `<button id="btnStop" class="stop-btn" title="${escapeHtml(def.stopTitle)}" aria-label="停止"><svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor"><rect x="3" y="3" width="10" height="10" rx="2"/></svg></button>`;
    document.getElementById('btnStop').addEventListener('click', async () => {
      const payload = await callServer('app_stop_run', { runId: run.id });
      applyPayload(payload);
      showToast('已停止任务');
    });
  } else {
    els.actionBtnWrap.innerHTML = `<button id="btnSend" class="send-btn" title="发送" aria-label="发送"><svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="8" y1="12.5" x2="8" y2="3.5"/><polyline points="4.2 7.2 8 3.4 11.8 7.2"/></svg></button>`;
    document.getElementById('btnSend').addEventListener('click', submitPrompt);
    syncSendBtnState();
  }

  renderContextUsage();
}

// Live "running" duration in the history sheet: refreshed once per second in place,
// so the pulse / spinner animations and the scroll position are never disturbed.
function updateHistoryLiveDurations() {
  if (!state.historyOpen) return;
  const nodes = els.historyDrawer.querySelectorAll('.history-live-dur');
  if (!nodes.length) return;
  const now = Date.now();
  for (const node of nodes) {
    const base = Number(node.dataset.baseMs) || 0;
    const startedAt = Number(node.dataset.startedAt) || now;
    node.textContent = formatDuration(base + Math.max(0, now - startedAt));
  }
}

function historyRenderSignature(threads, activeThreadKey) {
  const parts = threads.map((t) => {
    const latest = t.latestRun;
    const tail = t.isRunning ? 'R' : String(t.totalDurationMs || 0);
    return [
      t.key,
      latest.id,
      latest.status,
      latest.model,
      t.firstRun.title,
      t.runs.length,
      t.totalTurns,
      tail,
    ].join('~');
  });
  return `${activeThreadKey}|${parts.join('|')}`;
}

async function openThreadInPanel(thread, { closeHistory = false, closeSettings = false } = {}) {
  const latest = thread?.latestRun;
  if (!latest) return;
  const engineId = thread.provider === 'codex' ? 'codex' : 'claude';
  // The prompt history snapshot belongs to the conversation being left behind.
  resetPromptHistoryNav();
  // User picked a conversation: any response still in flight predates this choice.
  const epoch = ++state.viewEpoch;
  state.isNewDraft = false;
  state.selectedRunId = latest.id;
  state.subagentView = null;
  if (closeHistory) state.historyOpen = false;
  if (closeSettings) {
    state.settingsOpen = false;
    state.settingsView = 'main';
  }
  if (engineId !== state.activeProvider) {
    await switchProvider(engineId, { focusRunId: latest.id, silent: true });
    return;
  }
  renderHistoryDrawer();
  renderSettingsDrawer();
  const payload = await callServer('app_get_state', { selectedRunId: latest.id });
  applyPayload(payload, { expectedEpoch: epoch });
}

async function archiveThread(thread, archived) {
  if (!thread?.runs?.length) return;
  if (archived && thread.isRunning) {
    showToast('运行中的对话暂不可归档，请等待完成或先停止');
    return;
  }
  const ids = thread.runs.map((tr) => tr.id);
  const isCurrent =
    !state.isNewDraft && (ids.includes(state.selectedRunId) || ids.includes(state.activeRun?.id));
  const keepSelectedRunId =
    !state.isNewDraft && (!archived || !isCurrent) ? state.selectedRunId || state.activeRun?.id || undefined : undefined;
  const epoch = archived && isCurrent ? ++state.viewEpoch : state.viewEpoch;
  try {
    const payload = await callServer('app_archive_runs', {
      runIds: ids,
      archived: Boolean(archived),
      keepSelectedRunId,
    });
    for (const id of ids) {
      const cached = runCache.get(id);
      if (cached) {
        cached.archived = Boolean(archived);
        cached.archivedAt = archived ? Date.now() : null;
      }
    }
    if (archived && isCurrent) {
      resetPromptHistoryNav();
      state.isNewDraft = true;
      state.selectedRunId = null;
      state.activeRun = null;
    }
    if (payload) applyPayload(payload, { expectedEpoch: epoch });
    showToast(archived ? '已归档对话，可在设置中查看' : '已取消归档，对话已移回历史列表');
  } catch (err) {
    showToast((archived ? '归档失败: ' : '取消归档失败: ') + (err?.message || err));
  }
}

async function trashThread(thread, trashed) {
  if (!thread?.runs?.length) return;
  const ids = thread.runs.map((tr) => tr.id);
  const isCurrent =
    !state.isNewDraft && (ids.includes(state.selectedRunId) || ids.includes(state.activeRun?.id));
  const keepSelectedRunId =
    !state.isNewDraft && (!trashed || !isCurrent)
      ? state.selectedRunId || state.activeRun?.id || undefined
      : undefined;
  const epoch = trashed && isCurrent ? ++state.viewEpoch : state.viewEpoch;
  try {
    const payload = await callServer('app_trash_runs', {
      runIds: ids,
      trashed: Boolean(trashed),
      keepSelectedRunId,
    });
    const trashedAt = Date.now();
    for (const id of ids) {
      const cached = runCache.get(id);
      if (cached) {
        cached.trashed = Boolean(trashed);
        cached.trashedAt = trashed ? trashedAt : null;
        if (trashed) {
          cached.archived = false;
          cached.archivedAt = null;
        }
      }
    }
    if (trashed && isCurrent) {
      resetPromptHistoryNav();
      state.isNewDraft = true;
      state.selectedRunId = null;
      state.activeRun = null;
    }
    if (payload) applyPayload(payload, { expectedEpoch: epoch });
    showToast(trashed ? '已移入回收站，可在设置中还原' : '已还原对话，已移回历史列表');
  } catch (err) {
    showToast((trashed ? '移入回收站失败: ' : '还原失败: ') + (err?.message || err));
  }
}

async function deleteThread(thread, { fromTrash = false } = {}) {
  if (!thread?.runs?.length) return;
  const ids = thread.runs.map((tr) => tr.id);
  const isCurrent =
    !state.isNewDraft && (ids.includes(state.selectedRunId) || ids.includes(state.activeRun?.id));
  const keepSelectedRunId =
    !state.isNewDraft && !isCurrent ? state.selectedRunId || state.activeRun?.id || undefined : undefined;
  const epoch = isCurrent ? ++state.viewEpoch : state.viewEpoch;
  for (const id of ids) runCache.delete(id);
  const lastPayload = await callServer('app_delete_run', {
    runIds: ids,
    keepSelectedRunId,
  });
  if (isCurrent) {
    resetPromptHistoryNav();
    state.selectedRunId = null;
    state.activeRun = null;
    state.isNewDraft = true;
  }
  if (lastPayload) applyPayload(lastPayload, { expectedEpoch: epoch });
  showToast('已彻底删除对话');
}

async function emptyTrash() {
  const count = groupRunsIntoThreads(state.trashedRuns, { sortByTrashedAt: true }).length;
  if (!count) return;
  if (state.emptyTrashConfirmUntil <= Date.now()) {
    state.emptyTrashConfirmUntil = Date.now() + 4000;
    clearTimeout(state.emptyTrashConfirmTimer);
    renderTrashCountBadge();
    state.emptyTrashConfirmTimer = setTimeout(() => {
      state.emptyTrashConfirmUntil = 0;
      state.emptyTrashConfirmTimer = null;
      renderTrashCountBadge();
    }, 4000);
    return;
  }
  state.emptyTrashConfirmUntil = 0;
  clearTimeout(state.emptyTrashConfirmTimer);
  state.emptyTrashConfirmTimer = null;
  const ids = state.trashedRuns.map((r) => r.id);
  for (const id of ids) runCache.delete(id);
  const isCurrentTrashed = getActiveThread()?.isTrashed;
  const epoch = isCurrentTrashed ? ++state.viewEpoch : state.viewEpoch;
  try {
    const payload = await callServer('app_empty_trash', {
      keepSelectedRunId: !isCurrentTrashed ? state.selectedRunId || state.activeRun?.id : undefined,
    });
    if (isCurrentTrashed) {
      resetPromptHistoryNav();
      state.isNewDraft = true;
      state.selectedRunId = null;
      state.activeRun = null;
    }
    if (payload) applyPayload(payload, { expectedEpoch: epoch });
    showToast('已清空回收站');
  } catch (err) {
    showToast('清空回收站失败: ' + (err?.message || err));
  }
}

function renderArchivedList() {
  if (!els.archivedList) return;
  const threads = groupRunsIntoThreads(state.archivedRuns, { sortByArchivedAt: true });
  renderArchivedCountBadge();
  if (threads.length === 0) {
    delete els.archivedList.dataset.renderSig;
    els.archivedList.innerHTML = `
      <div class="archive-empty">
        <div>暂无已归档对话</div>
        <div class="archive-empty-sub">在历史列表中点击归档图标，可将不常用的对话收纳到这里</div>
      </div>
    `;
    return;
  }

  const activeThreadKey = !state.isNewDraft && state.activeRun ? threadKeyForRun(state.activeRun) : '';
  const sig = `arch|${historyRenderSignature(threads, activeThreadKey)}`;
  if (els.archivedList.dataset.renderSig === sig) return;
  els.archivedList.dataset.renderSig = sig;

  const prevScrollTop = els.archivedList.scrollTop;
  els.archivedList.innerHTML = '';
  for (const thread of threads) {
    const first = thread.firstRun;
    const latest = thread.latestRun;
    const item = document.createElement('div');
    const isSel = Boolean(activeThreadKey && activeThreadKey === thread.key);
    item.className = 'history-item archive-item' + (isSel ? ' selected' : '');
    const engineId = thread.provider === 'codex' ? 'codex' : 'claude';
    const engineLabel = engineId === 'codex' ? 'Codex' : 'Claude';
    const msgCountHtml = thread.runs.length > 1 ? `<span>${thread.runs.length} 条对话</span>` : '';

    item.innerHTML = `
      <div class="history-meta">
        <div class="history-title">
          <span class="history-status-dot ${
            latest.status === 'completed' ? 'completed' : latest.status === 'stopped' ? 'stopped' : 'failed'
          }"></span>
          <span class="source-tag engine-${engineId}">${engineLabel}</span>
          <span class="source-tag ${first.source === 'antigravity' ? 'antigravity' : 'user'}">${first.source === 'antigravity' ? 'Antigravity' : '手动'}</span>
          <span class="history-item-title">${escapeHtml(first.title)}</span>
        </div>
        <div class="history-sub">
          <span class="history-model" title="${escapeHtml(latest.model)}">${escapeHtml(latest.model)}</span>
          ${msgCountHtml}
          <span>${thread.totalTurns || 0} 轮</span>
          <span>${formatDuration(thread.totalDurationMs)}</span>
          <span>${formatTime(thread.archivedAt || latest.createdAt)}</span>
        </div>
      </div>
      <div class="history-right">
        <button class="icon-unarchive" type="button" title="取消归档" aria-label="取消归档">${UNARCHIVE_ICON_SVG}</button>
        <button class="icon-del" type="button" title="移至回收站" aria-label="移至回收站">${TRASH_ICON_SVG}</button>
      </div>
    `;

    item.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (e.target.closest('.icon-unarchive') || e.target.closest('.icon-del')) return;
      await openThreadInPanel(thread, { closeSettings: true });
    });

    item.querySelector('.icon-unarchive').addEventListener('click', async (e) => {
      e.stopPropagation();
      await archiveThread(thread, false);
    });

    item.querySelector('.icon-del').addEventListener('click', async (e) => {
      e.stopPropagation();
      await trashThread(thread, true);
    });

    els.archivedList.appendChild(item);
  }
  if (prevScrollTop) els.archivedList.scrollTop = prevScrollTop;
}

function renderTrashList() {
  if (!els.trashList) return;
  const threads = groupRunsIntoThreads(state.trashedRuns, { sortByTrashedAt: true });
  renderTrashCountBadge();
  if (threads.length === 0) {
    delete els.trashList.dataset.renderSig;
    els.trashList.innerHTML = `
      <div class="archive-empty">
        <div>回收站为空</div>
        <div class="archive-empty-sub">删除的历史对话会暂存在这里，支持随时还原或彻底删除</div>
      </div>
    `;
    return;
  }

  const activeThreadKey = !state.isNewDraft && state.activeRun ? threadKeyForRun(state.activeRun) : '';
  const sig = `trash|${historyRenderSignature(threads, activeThreadKey)}`;
  if (els.trashList.dataset.renderSig === sig) return;
  els.trashList.dataset.renderSig = sig;

  const prevScrollTop = els.trashList.scrollTop;
  els.trashList.innerHTML = '';
  for (const thread of threads) {
    const first = thread.firstRun;
    const latest = thread.latestRun;
    const item = document.createElement('div');
    const isSel = Boolean(activeThreadKey && activeThreadKey === thread.key);
    item.className = 'history-item trash-item' + (isSel ? ' selected' : '');
    const engineId = thread.provider === 'codex' ? 'codex' : 'claude';
    const engineLabel = engineId === 'codex' ? 'Codex' : 'Claude';
    const msgCountHtml = thread.runs.length > 1 ? `<span>${thread.runs.length} 条对话</span>` : '';
    item.innerHTML = `
      <div class="history-meta">
        <div class="history-title">
          <span class="history-status-dot ${
            latest.status === 'completed' ? 'completed' : latest.status === 'stopped' ? 'stopped' : 'failed'
          }"></span>
          <span class="source-tag engine-${engineId}">${engineLabel}</span>
          <span class="source-tag ${first.source === 'antigravity' ? 'antigravity' : 'user'}">${first.source === 'antigravity' ? 'Antigravity' : '手动'}</span>
          <span class="history-item-title">${escapeHtml(first.title)}</span>
        </div>
        <div class="history-sub">
          <span class="history-model" title="${escapeHtml(latest.model)}">${escapeHtml(latest.model)}</span>
          ${msgCountHtml}
          <span>${thread.totalTurns || 0} 轮</span>
          <span>${formatDuration(thread.totalDurationMs)}</span>
          <span>${formatTime(thread.trashedAt || latest.createdAt)}</span>
        </div>
      </div>
      <div class="history-right">
        <button class="icon-restore" type="button" title="还原对话" aria-label="还原对话">${RESTORE_ICON_SVG}</button>
        <button class="icon-del" type="button" title="彻底删除" aria-label="彻底删除">×</button>
      </div>
    `;
    item.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (e.target.closest('.icon-restore') || e.target.closest('.icon-del')) return;
      await openThreadInPanel(thread, { closeSettings: true });
    });
    item.querySelector('.icon-restore').addEventListener('click', async (e) => {
      e.stopPropagation();
      await trashThread(thread, false);
    });
    item.querySelector('.icon-del').addEventListener('click', async (e) => {
      e.stopPropagation();
      await deleteThread(thread, { fromTrash: true });
    });
    els.trashList.appendChild(item);
  }
  if (prevScrollTop) els.trashList.scrollTop = prevScrollTop;
}

function renderHistoryDrawer() {
  els.historyDrawer.classList.toggle('open', state.historyOpen);
  els.btnHistory.classList.toggle('active', state.historyOpen);
  if (!state.historyOpen) {
    // Drop the signature so re-opening always renders a fresh list.
    delete els.historyDrawer.dataset.renderSig;
    return;
  }

  const threads = groupRunsIntoThreads(state.runs);
  if (threads.length === 0) {
    delete els.historyDrawer.dataset.renderSig;
    els.historyDrawer.innerHTML = `<div style="padding:14px;text-align:center;color:var(--text-tertiary);font-size:12px;">暂无对话记录</div>`;
    return;
  }

  const activeThreadKey = !state.isNewDraft && state.activeRun ? threadKeyForRun(state.activeRun) : '';
  const sig = historyRenderSignature(threads, activeThreadKey);
  if (els.historyDrawer.dataset.renderSig === sig) {
    // Nothing structural changed — keep the DOM (and its animations) untouched.
    updateHistoryLiveDurations();
    return;
  }
  els.historyDrawer.dataset.renderSig = sig;

  const prevScrollTop = els.historyDrawer.scrollTop;
  els.historyDrawer.innerHTML = '';
  for (const thread of threads) {
    const first = thread.firstRun;
    const latest = thread.latestRun;
    const item = document.createElement('div');
    const isSel = Boolean(activeThreadKey && activeThreadKey === thread.key);
    item.className =
      'history-item' + (isSel ? ' selected' : '') + (thread.isRunning ? ' is-running' : '');
    const engineId = thread.provider === 'codex' ? 'codex' : 'claude';
    if (thread.isRunning) item.dataset.engine = engineId;
    const engineLabel = engineId === 'codex' ? 'Codex' : 'Claude';
    const msgCountHtml = thread.runs.length > 1 ? `<span>${thread.runs.length} 条对话</span>` : '';
    const runningRun = thread.runningRun;
    const runningBadgeHtml = thread.isRunning
      ? `<span class="history-running-badge"><span class="history-running-spinner"></span>运行中</span>`
      : '';
    const archiveBtnHtml = thread.isRunning
      ? ''
      : `<button class="icon-archive" type="button" title="归档对话" aria-label="归档对话">${ARCHIVE_ICON_SVG}</button>`;
    const durationHtml = thread.isRunning && runningRun
      ? `<span class="history-live-dur" data-base-ms="${Math.max(
          0,
          (thread.totalDurationMs || 0) - (runningRun.durationMs || 0)
        )}" data-started-at="${runningRun.startedAt || Date.now()}">${formatDuration(
          thread.totalDurationMs
        )}</span>`
      : `<span>${formatDuration(thread.totalDurationMs)}</span>`;

    item.innerHTML = `
      <div class="history-meta">
        <div class="history-title">
          <span class="history-status-dot ${
            thread.isRunning
              ? 'running'
              : latest.status === 'completed'
              ? 'completed'
              : latest.status === 'stopped'
              ? 'stopped'
              : 'failed'
          }"></span>
          <span class="source-tag engine-${engineId}">${engineLabel}</span>
          <span class="source-tag ${first.source === 'antigravity' ? 'antigravity' : 'user'}">${first.source === 'antigravity' ? 'Antigravity' : '手动'}</span>
          <span class="history-item-title">${escapeHtml(first.title)}</span>
        </div>
        <div class="history-sub">
          <span class="history-model" title="${escapeHtml(latest.model)}">${escapeHtml(latest.model)}</span>
          ${msgCountHtml}
          <span>${thread.totalTurns || 0} 轮</span>
          ${durationHtml}
          <span>${formatTime(latest.createdAt)}</span>
        </div>
      </div>
      <div class="history-right">
        ${runningBadgeHtml}
        ${archiveBtnHtml}
        <button class="icon-del" type="button" title="移至回收站" aria-label="移至回收站">${TRASH_ICON_SVG}</button>
      </div>
    `;

    item.addEventListener('click', async (e) => {
      if (e.target.closest('.icon-del') || e.target.closest('.icon-archive')) return;
      await openThreadInPanel(thread, { closeHistory: true });
    });

    const archiveBtn = item.querySelector('.icon-archive');
    if (archiveBtn) {
      archiveBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await archiveThread(thread, true);
      });
    }

    item.querySelector('.icon-del').addEventListener('click', async (e) => {
      e.stopPropagation();
      await trashThread(thread, true);
    });

    els.historyDrawer.appendChild(item);
  }
  if (prevScrollTop) els.historyDrawer.scrollTop = prevScrollTop;
}

// ---------------------------------------------------------------------------
// Ultra subagents: status helpers, run-strip quick bar, independent view
// ---------------------------------------------------------------------------

function uiSimpleHash(str) {
  let h = 5381;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

function subagentStatusMeta(sub) {
  const status = sub?.status || 'running';
  if (status === 'completed') return { icon: '✓', label: '已完成', cls: 'completed' };
  if (status === 'failed') return { icon: '❌', label: '失败', cls: 'failed' };
  return { icon: '●', label: '运行中', cls: 'running' };
}

function subagentElapsedMs(sub) {
  const start = Number(sub?.startedAt) || 0;
  if (!start) return 0;
  const end = Number(sub?.finishedAt) || Date.now();
  return Math.max(0, end - start);
}

function subagentLatestAction(sub) {
  const events = Array.isArray(sub?.events) ? sub.events : [];
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.kind === 'tool_use') {
      const sum = ev.summary ? `: ${ev.summary}` : '';
      return `${ev.name || 'Tool'}${sum}`.replace(/\s+/g, ' ').trim().slice(0, 60);
    }
  }
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if ((ev.kind === 'text' || ev.kind === 'thinking') && ev.text?.trim()) {
      return ev.text.replace(/\s+/g, ' ').trim().slice(0, 56);
    }
  }
  return String(sub?.liveStatus || '').trim().slice(0, 56);
}

function subagentStepCount(sub) {
  const events = Array.isArray(sub?.events) ? sub.events : [];
  return events.filter((ev) => ev.kind === 'tool_use').length;
}

function findSubagentByToolUseId(subagents, toolUseId) {
  if (!toolUseId || !Array.isArray(subagents)) return null;
  return (
    subagents.find((s) => s.parentToolUseId === toolUseId) ||
    subagents.find((s) => s.workflowId && s.workflowId === toolUseId) ||
    null
  );
}

function openSubagentView(runId, subagentId) {
  if (!runId || !subagentId) return;
  state.subagentView = { runId, subagentId };
  state.stickToBottom = true;
  renderRunSubagentsBar();
  renderTimeline();
}

function renderRunSubagentsBar() {
  const bar = els.runSubagentsBar;
  if (!bar) return;
  const thread = getActiveThread();
  const entries = [];
  const seen = new Set();
  const threadRuns = thread?.runs?.length ? thread.runs : state.activeRun ? [state.activeRun] : [];
  for (const r of threadRuns) {
    if (!r || !Array.isArray(r.subagents)) continue;
    for (const s of r.subagents) {
      if (!s || !s.id) continue;
      const k = `${r.id}:${s.id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      entries.push({ runId: r.id, sub: s });
    }
  }
  if (!entries.length) {
    bar.style.display = 'none';
    bar.innerHTML = '';
    bar.dataset.sig = '';
    return;
  }
  const running = entries.filter((e) => e.sub.status === 'running');
  const completed = entries.filter((e) => e.sub.status === 'completed');
  const failed = entries.filter((e) => e.sub.status === 'failed');
  const ordered = [...running, ...completed, ...failed];
  const threadKey = thread?.key || state.activeRun?.id || '';
  if (state.subagentsExpandedRunId !== threadKey) {
    state.subagentsExpandedRunId = threadKey;
    state.subagentsExpanded = false;
  }
  const hasOverflow = ordered.length > 1;
  const expanded = state.subagentsExpanded && hasOverflow;
  const activeKey = state.subagentView
    ? `${state.subagentView.runId}:${state.subagentView.subagentId}`
    : '';
  const sig = `${activeKey}|${expanded ? 1 : 0}|${ordered
    .map(
      ({ runId, sub: s }) =>
        `${runId}:${s.id}:${s.status}:${s.title || ''}:${s.phase || ''}:${subagentLatestAction(s)}`
    )
    .join('|')}`;
  if (bar.dataset.sig === sig && bar.style.display !== 'none') return;
  bar.dataset.sig = sig;
  bar.style.display = 'flex';
  const renderChip = ({ runId, sub: s }) => {
    const sm = subagentStatusMeta(s);
    const latest = subagentLatestAction(s);
    const active =
      state.subagentView &&
      state.subagentView.runId === runId &&
      state.subagentView.subagentId === s.id;
    const title = s.title || s.agentId || '子线程';
    return `<button type="button" class="subagent-chip ${sm.cls}${active ? ' active' : ''}" data-run-id="${escapeHtml(runId)}" data-sub-id="${escapeHtml(s.id)}" title="${escapeHtml(title + (latest ? ` · ${latest}` : ''))}">
      <span class="subagent-chip-status">${sm.icon}</span>
      <span class="subagent-chip-title">${escapeHtml(title)}</span>
      ${latest ? `<span class="subagent-chip-action">${escapeHtml(latest)}</span>` : ''}
    </button>`;
  };
  const fullSummary = `🧵 子线程 · ${running.length} 运行中 / 共 ${ordered.length}`;
  if (expanded) {
    bar.innerHTML = `
      <div class="subagents-bar-head">
        <span class="subagents-bar-summary">${escapeHtml(fullSummary)}</span>
        <button type="button" class="run-files-toggle" id="btnToggleSubagents">收起 ▴</button>
      </div>
      <div class="subagents-bar-expanded">
        ${ordered.map(renderChip).join('')}
      </div>
    `;
  } else {
    const previewEntries = hasOverflow ? ordered.slice(0, 1) : ordered;
    const hiddenCount = ordered.length - previewEntries.length;
    const compactLabel =
      running.length > 0
        ? `🧵 子线程 (${running.length}/${ordered.length}):`
        : `🧵 子线程${ordered.length > 1 ? ` (${ordered.length})` : ''}:`;
    bar.innerHTML = `
      <div class="subagents-bar-head">
        <span class="subagents-bar-summary" title="${escapeHtml(fullSummary)}">${escapeHtml(compactLabel)}</span>
        <div class="subagents-bar-preview">
          ${previewEntries.map(renderChip).join('')}
        </div>
        ${
          hasOverflow
            ? `<button type="button" class="run-files-toggle" id="btnToggleSubagents">+${hiddenCount} 展开 ▾</button>`
            : ''
        }
      </div>
    `;
  }
  bar.querySelectorAll('[data-sub-id]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openSubagentView(btn.getAttribute('data-run-id'), btn.getAttribute('data-sub-id'));
    });
  });
  const toggleBtn = bar.querySelector('#btnToggleSubagents');
  if (toggleBtn) {
    toggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      state.subagentsExpanded = !state.subagentsExpanded;
      renderRunSubagentsBar();
    });
  }
}

function renderSubagentBar(run, sub) {
  if (!els.subagentBar) return;
  if (!sub) {
    els.subagentBar.style.display = 'none';
    els.subagentBar.innerHTML = '';
    return;
  }
  const siblings = Array.isArray(run?.subagents) ? run.subagents : [];
  const sm = subagentStatusMeta(sub);
  const elapsed = formatDuration(subagentElapsedMs(sub));
  const typeTag = sub.kind === 'workflow' ? sub.phase || 'workflow' : sub.agentType || 'agent';
  els.subagentBar.style.display = 'flex';
  els.subagentBar.innerHTML = `
    <div class="subagent-bar-top">
      <button type="button" class="subagent-back-btn" id="btnBackMainThread">← 返回主线程</button>
      <div class="subagent-bar-title-wrap">
        <span class="subagent-bar-title">${escapeHtml(sub.title || sub.agentId || '子线程')}</span>
        <span class="subagent-bar-tags">
          <span class="sub-tag">${escapeHtml(typeTag)}</span>
          <span class="sub-status ${sm.cls}">${sm.icon} ${sm.label}</span>
          <span class="sub-elapsed">${elapsed}</span>
        </span>
      </div>
    </div>
    ${
      siblings.length > 1
        ? `<div class="subagent-bar-siblings">
            ${siblings
              .map((s) => {
                const ssm = subagentStatusMeta(s);
                const title = s.title || s.agentId || '子线程';
                return `<button type="button" class="subagent-sibling-chip ${ssm.cls}${s.id === sub.id ? ' active' : ''}" data-sub-id="${escapeHtml(s.id)}" title="${escapeHtml(title)}">
                  <span class="sub-chip-status">${ssm.icon}</span>
                  <span class="sub-chip-title">${escapeHtml(title)}</span>
                </button>`;
              })
              .join('')}
          </div>`
        : ''
    }
  `;
  els.subagentBar.querySelector('#btnBackMainThread')?.addEventListener('click', (e) => {
    e.stopPropagation();
    state.subagentView = null;
    state.stickToBottom = true;
    renderRunSubagentsBar();
    renderTimeline();
  });
  els.subagentBar.querySelectorAll('[data-sub-id]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.getAttribute('data-sub-id');
      if (id) openSubagentView(run.id, id);
    });
  });
}

// ---------------------------------------------------------------------------
// Interactive control request sheet (AskUserQuestion / permission / ExitPlanMode)
// ---------------------------------------------------------------------------

let lastFocusedInteractionId = '';

function currentPendingInteractions() {
  const run = state.activeRun;
  if (!run || !Array.isArray(run.pendingInteractions)) return [];
  return run.pendingInteractions;
}

function interactionSourceSubagent(run, interaction) {
  if (!interaction?.parentToolUseId || !Array.isArray(run?.subagents)) return null;
  return run.subagents.find((s) => s.parentToolUseId === interaction.parentToolUseId) || null;
}

function ensureInteractionDraft(interaction) {
  const questions =
    interaction.kind === 'question' && Array.isArray(interaction.input?.questions)
      ? interaction.input.questions
      : [];
  let draft = state.interactionDrafts.get(interaction.requestId);
  if (!draft) {
    draft = {
      requestId: interaction.requestId,
      idx: 0,
      qStates: questions.map(() => ({ selected: [], otherText: '', otherActive: false })),
      denyReason: '',
      busy: false,
    };
    state.interactionDrafts.set(interaction.requestId, draft);
  } else {
    while (draft.qStates.length < questions.length) {
      draft.qStates.push({ selected: [], otherText: '', otherActive: false });
    }
    if (draft.idx >= questions.length) draft.idx = Math.max(0, questions.length - 1);
  }
  return draft;
}

function hideInteractionSheet() {
  const sheet = els.interactionSheet;
  if (!sheet) return;
  sheet.classList.remove('open');
  sheet.style.display = 'none';
  sheet.innerHTML = '';
  sheet.dataset.sig = '';
}

function buildQuestionSheetHtml(run, interaction, draft, pending, questions) {
  const q = questions[draft.idx] || {};
  const qState = draft.qStates[draft.idx] || { selected: [], otherText: '', otherActive: false };
  const multi = Boolean(q.multiSelect);
  const options = Array.isArray(q.options) ? q.options : [];
  const sourceSub = interactionSourceSubagent(run, interaction);
  const isRecommended = (label) => /(\(recommended\)|\b推荐\b)/i.test(String(label || ''));
  const optionHtml = options
    .map((opt, i) => {
      const label = String(opt?.label ?? '');
      const selected = Array.isArray(qState.selected) && qState.selected.includes(label);
      const rec = isRecommended(label) || isRecommended(opt?.description);
      return `<button type="button" class="interaction-option ${selected ? 'selected' : ''} ${multi ? 'multi' : 'single'}" data-option-idx="${i}" data-option-label="${escapeHtml(label)}">
        <span class="interaction-option-num">${i + 1}</span>
        <span class="interaction-option-main">
          <span class="interaction-option-label">${escapeHtml(label)}${rec ? '<span class="rec-badge">推荐</span>' : ''}</span>
          ${opt?.description ? `<span class="interaction-option-desc">${escapeHtml(opt.description)}</span>` : ''}
          ${opt?.preview ? `<pre class="interaction-option-preview">${escapeHtml(opt.preview)}</pre>` : ''}
        </span>
        <span class="interaction-option-check">${multi ? (selected ? '☑' : '☐') : selected ? '●' : '○'}</span>
      </button>`;
    })
    .join('');
  const otherActive = Boolean(qState.otherActive || qState.otherText);
  const otherHtml = `<div class="interaction-option interaction-other ${otherActive ? 'selected' : ''}" data-other-card="1">
    <span class="interaction-option-num">${options.length + 1}</span>
    <span class="interaction-option-main">
      <span class="interaction-option-label">其他（自定义输入）</span>
      <input type="text" class="interaction-other-input" id="interactionOtherInput" placeholder="输入你的自定义回答..." value="${escapeHtml(qState.otherText || '')}" />
    </span>
    <span class="interaction-option-check">${multi ? (otherActive ? '☑' : '☐') : otherActive ? '●' : '○'}</span>
  </div>`;
  return `
    <div class="interaction-sheet-head">
      <div class="interaction-sheet-title">
        <span class="interaction-title-main">❓ 需要你的回答</span>
        ${sourceSub ? `<span class="interaction-source">来自子线程: ${escapeHtml(sourceSub.title || sourceSub.agentId || '子线程')}</span>` : ''}
      </div>
      <div class="interaction-sheet-meta">
        ${questions.length > 1 ? `<span class="interaction-pager">${draft.idx + 1} / ${questions.length}</span>` : ''}
        ${pending.length > 1 ? `<span class="interaction-queue">还有 ${pending.length - 1} 条待处理</span>` : ''}
      </div>
    </div>
    <div class="interaction-sheet-body">
      <div class="interaction-question">
        <div class="interaction-question-head">
          ${q.header ? `<span class="interaction-q-header">${escapeHtml(q.header)}</span>` : ''}
          <span class="interaction-q-type">${multi ? '多选' : '单选'}</span>
        </div>
        <div class="interaction-question-text">${escapeHtml(q.question || '')}</div>
        <div class="interaction-options">${optionHtml}${otherHtml}</div>
      </div>
    </div>
    <div class="interaction-sheet-actions">
      <button type="button" class="interaction-btn ghost" data-action="cancel" ${draft.busy ? 'disabled' : ''}>跳过 / 取消</button>
      <div class="interaction-actions-right">
        ${
          questions.length > 1
            ? `<button type="button" class="interaction-btn" data-action="prev" ${draft.idx === 0 || draft.busy ? 'disabled' : ''}>上一题</button>
               <button type="button" class="interaction-btn" data-action="next" ${draft.idx >= questions.length - 1 || draft.busy ? 'disabled' : ''}>下一题</button>`
            : ''
        }
        <button type="button" class="interaction-btn primary" data-action="submit" ${draft.busy ? 'disabled' : ''}>${draft.busy ? '提交中...' : '提交回答'}</button>
      </div>
    </div>
  `;
}

function buildPermissionSheetHtml(run, interaction, draft, pending) {
  const input = interaction.input && typeof interaction.input === 'object' ? interaction.input : {};
  const toolName = interaction.toolName || '';
  const displayName = interaction.displayName || toolName || 'Tool';
  const sourceSub = interactionSourceSubagent(run, interaction);
  const isPlanExit = interaction.kind === 'plan_exit' || toolName === 'ExitPlanMode';
  let previewHtml = '';
  if (toolName === 'Bash' || toolName === 'PowerShell') {
    previewHtml = `${
      input.description
        ? `<div class="interaction-perm-desc">${escapeHtml(String(input.description))}</div>`
        : ''
    }<pre class="interaction-perm-code">${escapeHtml(String(input.command || ''))}</pre>`;
  } else if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(toolName)) {
    const fp = input.file_path || input.path || input.notebook_path || '';
    let detail = '';
    if (toolName === 'Write' && typeof input.content === 'string') {
      detail = input.content.length > 2400 ? input.content.slice(0, 2400) + '\n... [已截断]' : input.content;
    } else if (toolName === 'Edit') {
      const parts = [];
      if (typeof input.old_string === 'string') parts.push(`- ${input.old_string}`);
      if (typeof input.new_string === 'string') parts.push(`+ ${input.new_string}`);
      detail = parts.join('\n');
    } else if (toolName === 'MultiEdit' && Array.isArray(input.edits)) {
      detail = input.edits
        .map((ed, i) => `# Edit ${i + 1}\n- ${ed?.old_string || ''}\n+ ${ed?.new_string || ''}`)
        .join('\n\n');
    } else if (toolName === 'NotebookEdit' && typeof input.new_source === 'string') {
      detail = input.new_source;
    }
    if (detail.length > 2400) detail = detail.slice(0, 2400) + '\n... [已截断]';
    previewHtml = `<div class="interaction-perm-path">📄 ${escapeHtml(String(fp))}</div>${
      detail ? `<pre class="interaction-perm-code">${escapeHtml(detail)}</pre>` : ''
    }`;
  } else if (isPlanExit) {
    const plan =
      typeof input.plan === 'string'
        ? input.plan
        : typeof input.planText === 'string'
        ? input.planText
        : typeof input.planMarkdown === 'string'
        ? input.planMarkdown
        : input;
    previewHtml = `<pre class="interaction-perm-code plan-preview">${escapeHtml(
      typeof plan === 'string' ? plan : JSON.stringify(plan, null, 2)
    )}</pre>`;
  } else {
    previewHtml = `<pre class="interaction-perm-code">${escapeHtml(JSON.stringify(input, null, 2))}</pre>`;
  }
  if (interaction.decisionReason) {
    previewHtml += `<div class="interaction-perm-reason">${escapeHtml(interaction.decisionReason)}</div>`;
  }
  if (interaction.blockedPath) {
    previewHtml += `<div class="interaction-perm-path">${escapeHtml(interaction.blockedPath)}</div>`;
  }
  return `
    <div class="interaction-sheet-head">
      <div class="interaction-sheet-title">
        <span class="interaction-title-main">${isPlanExit ? '📋 退出计划模式确认' : '🛡️ 需要权限确认'}</span>
        <span class="interaction-tool-badge">${escapeHtml(displayName)}</span>
        ${sourceSub ? `<span class="interaction-source">来自子线程: ${escapeHtml(sourceSub.title || sourceSub.agentId || '子线程')}</span>` : ''}
      </div>
      <div class="interaction-sheet-meta">
        ${pending.length > 1 ? `<span class="interaction-queue">还有 ${pending.length - 1} 条待处理</span>` : ''}
      </div>
    </div>
    <div class="interaction-sheet-body">
      <div class="interaction-perm-preview">${previewHtml}</div>
      <input type="text" class="interaction-deny-input" id="interactionDenyReason" placeholder="拒绝原因（可选）" value="${escapeHtml(draft.denyReason || '')}" />
    </div>
    <div class="interaction-sheet-actions">
      <button type="button" class="interaction-btn ghost danger" data-action="deny" ${draft.busy ? 'disabled' : ''}>拒绝</button>
      <div class="interaction-actions-right">
        <button type="button" class="interaction-btn primary" data-action="allow" ${draft.busy ? 'disabled' : ''}>${draft.busy ? '提交中...' : '允许继续'}</button>
      </div>
    </div>
  `;
}

function updateQuestionSelectionUI(sheet, draft, questions) {
  const q = questions[draft.idx] || {};
  const qState = draft.qStates[draft.idx];
  if (!qState) return;
  const multi = Boolean(q.multiSelect);
  sheet.querySelectorAll('[data-option-label]').forEach((el) => {
    const label = el.getAttribute('data-option-label') || '';
    const selected = Array.isArray(qState.selected) && qState.selected.includes(label);
    el.classList.toggle('selected', selected);
    const check = el.querySelector('.interaction-option-check');
    if (check) check.textContent = multi ? (selected ? '☑' : '☐') : selected ? '●' : '○';
  });
  const otherCard = sheet.querySelector('[data-other-card]');
  if (otherCard) {
    const otherActive = Boolean(qState.otherActive || qState.otherText);
    otherCard.classList.toggle('selected', otherActive);
    const check = otherCard.querySelector('.interaction-option-check');
    if (check) check.textContent = multi ? (otherActive ? '☑' : '☐') : otherActive ? '●' : '○';
  }
}

async function submitInteractionResponse(run, interaction, decision, draft) {
  if (!run || !interaction || draft.busy) return;
  draft.busy = true;
  renderInteractionSheet();
  try {
    const payload = await callServer('app_respond_interaction', {
      runId: run.id,
      requestId: interaction.requestId,
      action: decision.action,
      ...(decision.answers ? { answers: decision.answers } : {}),
      ...(decision.message ? { message: decision.message } : {}),
      ...(decision.updatedInput ? { updatedInput: decision.updatedInput } : {}),
    });
    draft.busy = false;
    state.interactionDrafts.delete(interaction.requestId);
    if (payload && (payload.activeRun !== undefined || payload.revision !== undefined)) {
      applyPayload(payload);
    } else {
      requestImmediatePoll();
    }
  } catch (err) {
    draft.busy = false;
    renderInteractionSheet();
    showToast('提交交互失败: ' + (err?.message || err));
  }
}

function bindInteractionSheetEvents(sheet, run, interaction, draft, pending, questions) {
  if (interaction.kind === 'question') {
    const q = questions[draft.idx] || {};
    const multi = Boolean(q.multiSelect);
    const qState = draft.qStates[draft.idx];
    sheet.querySelectorAll('[data-option-label]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const label = btn.getAttribute('data-option-label') || '';
        if (!qState) return;
        if (multi) {
          const idx = qState.selected.indexOf(label);
          if (idx >= 0) qState.selected.splice(idx, 1);
          else qState.selected.push(label);
        } else {
          qState.selected = [label];
          qState.otherActive = false;
        }
        updateQuestionSelectionUI(sheet, draft, questions);
      });
    });
    const otherCard = sheet.querySelector('[data-other-card]');
    const otherInput = sheet.querySelector('#interactionOtherInput');
    if (otherCard && otherInput) {
      const activateOther = () => {
        if (!qState) return;
        qState.otherActive = true;
        if (!multi) qState.selected = [];
        updateQuestionSelectionUI(sheet, draft, questions);
      };
      otherCard.addEventListener('click', (e) => {
        e.stopPropagation();
        activateOther();
        otherInput.focus();
      });
      otherInput.addEventListener('focus', activateOther);
      otherInput.addEventListener('input', () => {
        if (!qState) return;
        qState.otherText = otherInput.value;
        qState.otherActive = Boolean(otherInput.value.trim()) || document.activeElement === otherInput;
        if (!multi && qState.otherActive) qState.selected = [];
        updateQuestionSelectionUI(sheet, draft, questions);
      });
    }
    sheet.querySelector('[data-action="cancel"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      submitInteractionResponse(
        run,
        interaction,
        { action: 'deny', message: '用户跳过/取消了此问题' },
        draft
      );
    });
    sheet.querySelector('[data-action="prev"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (draft.idx > 0) {
        draft.idx -= 1;
        renderInteractionSheet();
      }
    });
    sheet.querySelector('[data-action="next"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (draft.idx < questions.length - 1) {
        draft.idx += 1;
        renderInteractionSheet();
      }
    });
    sheet.querySelector('[data-action="submit"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const answers = {};
      for (let i = 0; i < questions.length; i++) {
        const qq = questions[i] || {};
        const st = draft.qStates[i] || { selected: [], otherText: '', otherActive: false };
        const parts = [];
        if (Array.isArray(st.selected)) parts.push(...st.selected.filter(Boolean));
        const otherText = String(st.otherText || '').trim();
        if (otherText && (st.otherActive || parts.length === 0)) parts.push(otherText);
        if (!parts.length) {
          draft.idx = i;
          renderInteractionSheet();
          showToast('请先回答当前问题');
          return;
        }
        answers[String(qq.question ?? qq.header ?? i)] = parts.join(', ');
      }
      submitInteractionResponse(run, interaction, { action: 'allow', answers }, draft);
    });
  } else {
    const denyInput = sheet.querySelector('#interactionDenyReason');
    denyInput?.addEventListener('input', () => {
      draft.denyReason = denyInput.value;
    });
    sheet.querySelector('[data-action="deny"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const message = String(draft.denyReason || '').trim() || '用户拒绝了此操作';
      submitInteractionResponse(run, interaction, { action: 'deny', message }, draft);
    });
    sheet.querySelector('[data-action="allow"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      submitInteractionResponse(run, interaction, { action: 'allow' }, draft);
    });
  }
}

function renderInteractionSheet() {
  const sheet = els.interactionSheet;
  if (!sheet) return;
  const run = state.activeRun;
  const pending = currentPendingInteractions();
  const pendingIds = new Set(pending.map((p) => p.requestId));
  for (const key of Array.from(state.interactionDrafts.keys())) {
    if (!pendingIds.has(key)) state.interactionDrafts.delete(key);
  }
  if (!run || !pending.length) {
    lastFocusedInteractionId = '';
    hideInteractionSheet();
    return;
  }
  const interaction = pending[0];
  const draft = ensureInteractionDraft(interaction);
  const questions =
    interaction.kind === 'question' && Array.isArray(interaction.input?.questions)
      ? interaction.input.questions
      : [];
  const inputSig = uiSimpleHash(JSON.stringify(interaction.input || {}));
  const sig = `${run.id}|${interaction.requestId}|${interaction.kind}|${draft.idx}|${questions.length}|${pending.length}|${draft.busy ? 1 : 0}|${inputSig}`;
  if (sheet.dataset.sig === sig && sheet.style.display !== 'none') {
    return;
  }
  sheet.style.display = 'flex';
  sheet.classList.add('open');
  sheet.dataset.sig = sig;
  sheet.innerHTML =
    interaction.kind === 'question'
      ? buildQuestionSheetHtml(run, interaction, draft, pending, questions)
      : buildPermissionSheetHtml(run, interaction, draft, pending);
  bindInteractionSheetEvents(sheet, run, interaction, draft, pending, questions);
  if (lastFocusedInteractionId !== interaction.requestId) {
    lastFocusedInteractionId = interaction.requestId;
    requestAnimationFrame(() => {
      if (sheet.style.display === 'none') return;
      const first = sheet.querySelector(
        '.interaction-option, .interaction-other-input, .interaction-primary-btn, .interaction-btn.primary, input, textarea'
      );
      first?.focus?.({ preventScroll: true });
    });
  }
}

document.addEventListener('keydown', (e) => {
  const sheet = els.interactionSheet;
  if (!sheet || sheet.style.display === 'none') return;
  if (e.key === 'Escape') {
    if (!sheet.contains(document.activeElement) && (state.settingsOpen || state.historyOpen)) return;
    e.preventDefault();
    const btn = sheet.querySelector('[data-action="cancel"], [data-action="deny"]');
    btn?.click();
  } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    const btn = sheet.querySelector('[data-action="submit"], [data-action="allow"]');
    btn?.click();
  }
});

function renderRunStrip() {
  const thread = getActiveThread();
  const run = thread?.latestRun || null;
  if (els.headerRunTitle) {
    const title = thread?.firstRun?.title ? String(thread.firstRun.title).trim() : '';
    els.headerRunTitle.textContent = title;
    els.headerRunTitle.title = title;
  }
  if (!thread || !run) {
    els.runStrip.style.display = 'none';
    renderRunSubagentsBar();
    return;
  }
  els.runStrip.style.display = 'flex';
  const engineId = thread.provider === 'codex' ? 'codex' : 'claude';
  if (els.runEngineTag) {
    els.runEngineTag.className = `source-tag engine-${engineId}`;
    els.runEngineTag.textContent = engineId === 'codex' ? 'Codex' : 'Claude Code';
  }
  const firstSource = thread.firstRun.source === 'antigravity';
  els.runSourceTag.className = `source-tag ${firstSource ? 'antigravity' : 'user'}`;
  els.runSourceTag.textContent = firstSource ? 'Antigravity 派发' : '手动发送';
  els.runTurnsChip.textContent = `${thread.totalTurns || 0} 轮`;
  if (els.runArchivedBanner) {
    els.runArchivedBanner.style.display = thread.isArchived && !thread.isTrashed ? 'flex' : 'none';
  }
  if (els.runTrashedBanner) {
    els.runTrashedBanner.style.display = thread.isTrashed ? 'flex' : 'none';
  }

  const files = thread.modifiedFiles || [];
  if (state.filesExpandedRunId !== thread.key) {
    state.filesExpandedRunId = thread.key;
    state.filesExpanded = false;
  }
  const expanded = state.filesExpanded && files.length > 2;
  const filesSig = `${thread.key}|${expanded ? 1 : 0}|${files.join('|')}`;
  if (els.runFilesRow.dataset.sig !== filesSig) {
    els.runFilesRow.dataset.sig = filesSig;
    if (files.length) {
      els.runFilesRow.style.display = 'flex';
      const renderChip = (fp) =>
        `<span class="chip clickable file-chip" data-open-file="${escapeHtml(fp)}" title="${escapeHtml(fp)}">📄 ${escapeHtml(baseName(fp))}</span>`;
      const hasOverflow = files.length > 2;
      if (expanded) {
        els.runFilesRow.innerHTML = `
          <div class="run-files-head">
            <span class="run-files-label">改动文件 (${files.length})</span>
            <button type="button" class="run-files-toggle" id="btnToggleRunFiles">收起 ▴</button>
          </div>
          <div class="run-files-expanded">
            ${files.map(renderChip).join('')}
          </div>
        `;
      } else {
        const previewFiles = hasOverflow ? files.slice(0, 2) : files;
        const hiddenCount = files.length - previewFiles.length;
        els.runFilesRow.innerHTML = `
          <div class="run-files-head">
            <span class="run-files-label">改动文件${files.length > 1 ? ` (${files.length})` : ''}:</span>
            <div class="run-files-preview">
              ${previewFiles.map(renderChip).join('')}
            </div>
            ${
              hasOverflow
                ? `<button type="button" class="run-files-toggle" id="btnToggleRunFiles">+${hiddenCount} 展开 ▾</button>`
                : ''
            }
          </div>
        `;
      }
      els.runFilesRow.querySelectorAll('[data-open-file]').forEach((chip) => {
        chip.addEventListener('click', () => openWorkspaceFile(chip.getAttribute('data-open-file')));
      });
      const toggleBtn = els.runFilesRow.querySelector('#btnToggleRunFiles');
      if (toggleBtn) {
        toggleBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          state.filesExpanded = !state.filesExpanded;
          renderRunStrip();
        });
      }
    } else {
      els.runFilesRow.style.display = 'none';
      els.runFilesRow.innerHTML = '';
    }
  }
  renderRunSubagentsBar();
}

// Shared incremental event-stream renderer used by both the main timeline and the
// independent subagent view. Every node is keyed so polling updates in place.
function renderEventStream({
  events,
  idPrefix,
  runStatus,
  nodes,
  registerNode,
  appendNode,
  subagents = [],
  isSubagentView = false,
  runId = '',
}) {
  const list = Array.isArray(events) ? events : [];
  const resultsByToolId = new Map();
  const interactionsByToolUseId = new Map();
  const questionToolUseIds = new Set();
  for (const ev of list) {
    if (!ev) continue;
    if (ev.kind === 'tool_result' && ev.toolUseId) {
      resultsByToolId.set(ev.toolUseId, ev);
    } else if (ev.kind === 'interaction') {
      if (ev.toolUseId) interactionsByToolUseId.set(ev.toolUseId, ev);
      if (ev.requestId) interactionsByToolUseId.set(`req:${ev.requestId}`, ev);
    } else if (ev.kind === 'tool_use' && ev.name === 'AskUserQuestion' && ev.toolUseId) {
      questionToolUseIds.add(ev.toolUseId);
    }
  }

  for (const ev of list) {
    if (!ev || ev.kind === 'tool_result') continue;

    if (ev.kind === 'system') {
      const nodeKey = `${idPrefix}:system:${ev.seq}`;
      const label = `${formatTime(ev.ts)} · ${ev.text}`;
      let div = nodes.get(nodeKey);
      if (!div) {
        div = document.createElement('div');
        div.className = 'ev-system';
        appendNode(div);
      }
      if (div.textContent !== label) {
        div.textContent = label;
      }
      registerNode(nodeKey, div);
      continue;
    }

    if (ev.kind === 'interaction') {
      if (ev.interactionKind === 'question' && ev.toolUseId && questionToolUseIds.has(ev.toolUseId)) {
        continue;
      }
      const nodeKey = `${idPrefix}:interaction:${ev.seq}`;
      const sig = `${ev.action || ''}:${ev.text || ''}`;
      let div = nodes.get(nodeKey);
      if (!div) {
        div = document.createElement('div');
        div.className = 'ev-interaction';
        appendNode(div);
      }
      if (div.dataset.sig !== sig) {
        div.dataset.sig = sig;
        div.classList.toggle('denied', ev.action === 'deny');
        div.innerHTML = `<span class="ev-interaction-icon">${ev.action === 'deny' ? '⛔' : '✓'}</span><span class="ev-interaction-text">${escapeHtml(ev.text || (ev.action === 'deny' ? '已拒绝' : '已允许'))}</span>`;
      }
      registerNode(nodeKey, div);
      continue;
    }

    if (ev.kind === 'thinking') {
      const stateKey = `${idPrefix}:${ev.seq}`;
      const nodeKey = `${idPrefix}:thinking:${ev.seq}`;
      const isOpen = state.expandedThinking.has(stateKey);
      const text = ev.text || '';
      const label = ev.done ? `💭 思考过程 · ${text.length} 字` : `💭 正在思考... · ${text.length} 字`;

      let card = nodes.get(nodeKey);
      if (!card) {
        card = document.createElement('div');
        card.className = 'ev-thinking' + (isOpen ? ' open' : '');
        card.innerHTML = `
          <div class="ev-thinking-head">
            <span class="ev-thinking-label"></span>
            <span class="ev-thinking-arrow"></span>
          </div>
          <div class="ev-thinking-body"></div>
        `;
        card.querySelector('.ev-thinking-head').addEventListener('click', () => {
          if (state.expandedThinking.has(stateKey)) state.expandedThinking.delete(stateKey);
          else state.expandedThinking.add(stateKey);
          renderTimeline();
        });
        appendNode(card);
      }

      card.classList.toggle('open', isOpen);
      const labelEl = card.querySelector('.ev-thinking-label');
      const arrowEl = card.querySelector('.ev-thinking-arrow');
      const bodyEl = card.querySelector('.ev-thinking-body');
      if (labelEl.textContent !== label) labelEl.textContent = label;
      arrowEl.textContent = isOpen ? '▾' : '▸';

      if (bodyEl.dataset.textLen !== String(text.length) || bodyEl.textContent !== text) {
        const savedTop = bodyEl.scrollTop;
        bodyEl.textContent = text;
        bodyEl.dataset.textLen = String(text.length);
        bodyEl.scrollTop = savedTop;
      }
      registerNode(nodeKey, card);
      continue;
    }

    if (ev.kind === 'tool_use') {
      const stateKey = `${idPrefix}:${ev.seq}`;
      const resultEv = ev.toolUseId ? resultsByToolId.get(ev.toolUseId) : null;
      const inputStr = ev.input ? JSON.stringify(ev.input, null, 2) : ev.inputJson || '';
      const resultStr = resultEv ? resultEv.output || '(无输出)' : '';
      const bodySig = `${inputStr.length}:${resultStr.length}:${resultEv ? (resultEv.isError ? 'E' : 'O') : 'N'}`;

      // ----- AskUserQuestion: polished Q&A record card -----
      if (ev.name === 'AskUserQuestion') {
        const nodeKey = `${idPrefix}:qa:${ev.seq}`;
        const interactionEv = ev.toolUseId ? interactionsByToolUseId.get(ev.toolUseId) : null;
        const questions = Array.isArray(ev.input?.questions) ? ev.input.questions : [];
        const answers = ev.answers || interactionEv?.answers || null;
        const denied =
          ev.interactionAction === 'deny' ||
          interactionEv?.action === 'deny' ||
          Boolean(resultEv?.isError && !answers);
        const pendingInteraction = (state.activeRun?.pendingInteractions || []).some(
          (p) => p && p.toolUseId && p.toolUseId === ev.toolUseId
        );
        const qSig = uiSimpleHash(
          JSON.stringify({
            questions,
            answers,
            denied,
            pending: pendingInteraction,
            msg: interactionEv?.message || ev.interactionMessage || '',
          })
        );
        let card = nodes.get(nodeKey);
        if (!card) {
          card = document.createElement('div');
          card.className = 'ev-qa-card';
          card.innerHTML = `
            <div class="ev-qa-head">
              <span class="ev-qa-title">❓ 问答记录</span>
              <span class="ev-qa-status"></span>
            </div>
            <div class="ev-qa-body"></div>
          `;
          appendNode(card);
        }
        if (card.dataset.sig !== qSig) {
          card.dataset.sig = qSig;
          const statusEl = card.querySelector('.ev-qa-status');
          if (answers) {
            statusEl.textContent = '✓ 已回答';
            statusEl.className = 'ev-qa-status done';
          } else if (denied) {
            statusEl.textContent = '已跳过';
            statusEl.className = 'ev-qa-status denied';
          } else {
            statusEl.textContent = '⏳ 等待回答';
            statusEl.className = 'ev-qa-status pending';
          }
          const bodyEl = card.querySelector('.ev-qa-body');
          if (!questions.length) {
            bodyEl.innerHTML = `<div class="ev-qa-empty">${escapeHtml(interactionEv?.text || '等待用户回答…')}</div>`;
          } else {
            bodyEl.innerHTML = questions
              .map((q) => {
                const question = String(q?.question || q?.header || '');
                const ans = answers ? answers[question] : '';
                let answerHtml;
                if (ans) {
                  answerHtml = `<span class="ev-qa-answer">✓ ${escapeHtml(String(ans))}</span>`;
                } else if (denied) {
                  const msg = interactionEv?.message || ev.interactionMessage || '';
                  answerHtml = `<span class="ev-qa-skipped">已跳过${msg ? `：${escapeHtml(msg)}` : ''}</span>`;
                } else {
                  answerHtml = '<span class="ev-qa-pending">等待回答…</span>';
                }
                return `<div class="ev-qa-item">
                  <div class="ev-qa-q">${q?.header ? `<span class="ev-qa-header">${escapeHtml(q.header)}</span>` : ''}<span>${escapeHtml(question)}</span></div>
                  <div class="ev-qa-a">${answerHtml}</div>
                </div>`;
              })
              .join('');
          }
        }
        registerNode(nodeKey, card);
        continue;
      }

      // ----- Agent / Task subagent card -----
      if (ev.name === 'Agent' || ev.name === 'Task') {
        const nodeKey = `${idPrefix}:subagent:${ev.seq}`;
        const isOpen = state.expandedTools.has(stateKey);
        let sub = (ev.subagentId && subagents.find((s) => s.id === ev.subagentId)) || null;
        if (!sub) sub = findSubagentByToolUseId(subagents, ev.toolUseId);
        const subId = sub?.id || '';
        const status =
          sub?.status || (ev.done ? (resultEv?.isError ? 'failed' : 'completed') : 'running');
        const sm = subagentStatusMeta({ status });
        const title =
          sub?.title || ev.input?.description || ev.input?.subagent_type || ev.summary || '子线程';
        const typeTag = sub?.agentType || ev.input?.subagent_type || ev.input?.type || 'agent';
        const steps = sub ? subagentStepCount(sub) : 0;
        const elapsed = sub ? formatDuration(subagentElapsedMs(sub)) : '';
        const latest = sub ? subagentLatestAction(sub) : ev.summary || '';
        let card = nodes.get(nodeKey);
        if (!card) {
          card = document.createElement('div');
          card.className = 'ev-tool ev-subagent-card agent-card';
          card.innerHTML = `
            <div class="ev-tool-head">
              <div class="ev-tool-left">
                <span class="tool-badge"></span>
                <span class="tool-summary"></span>
              </div>
              <div class="ev-tool-right">
                <button class="subagent-open-btn" type="button" style="display:none;">查看子线程 →</button>
                <span class="tool-status" style="font-size:11px;"></span>
                <span class="tool-arrow" style="font-size:11px;color:var(--text-tertiary);"></span>
              </div>
            </div>
            <div class="subagent-card-meta"></div>
            <div class="ev-tool-body"></div>
          `;
          card.querySelector('.ev-tool-head').addEventListener('click', () => {
            if (state.expandedTools.has(stateKey)) state.expandedTools.delete(stateKey);
            else state.expandedTools.add(stateKey);
            renderTimeline();
          });
          card.querySelector('.subagent-open-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            const sid = card.dataset.subId;
            if (sid && runId) openSubagentView(runId, sid);
          });
          appendNode(card);
        }
        card.classList.toggle('open', isOpen);
        card.classList.toggle('error', Boolean(resultEv?.isError));
        card.classList.toggle('running', status === 'running');
        card.classList.toggle('completed', status === 'completed');
        card.classList.toggle('failed', status === 'failed');
        card.dataset.subId = subId;
        const badgeEl = card.querySelector('.tool-badge');
        const sumEl = card.querySelector('.tool-summary');
        const openBtn = card.querySelector('.subagent-open-btn');
        const statusEl = card.querySelector('.tool-status');
        const arrowEl = card.querySelector('.tool-arrow');
        const metaEl = card.querySelector('.subagent-card-meta');
        const bodyEl = card.querySelector('.ev-tool-body');
        badgeEl.textContent = `${ev.name === 'Task' ? '🤖' : '🧵'} ${ev.name}`;
        sumEl.textContent = title;
        sumEl.title = title;
        openBtn.style.display = sub ? 'inline-flex' : 'none';
        statusEl.textContent = sm.icon;
        statusEl.style.color =
          status === 'failed'
            ? 'var(--danger)'
            : status === 'completed'
            ? 'var(--success)'
            : 'var(--accent)';
        arrowEl.textContent = isOpen ? '▾' : '▸';
        const metaHtml = `
          <span class="sub-tag">${escapeHtml(String(typeTag))}</span>
          <span class="sub-status ${sm.cls}">${sm.icon} ${sm.label}</span>
          <span class="sub-meta-item">${steps} 步</span>
          ${elapsed ? `<span class="sub-meta-item">${elapsed}</span>` : ''}
          ${latest ? `<span class="sub-latest" title="${escapeHtml(latest)}">${escapeHtml(latest)}</span>` : ''}
        `;
        if (metaEl.dataset.sig !== metaHtml) {
          metaEl.dataset.sig = metaHtml;
          metaEl.innerHTML = metaHtml;
        }
        if (bodyEl.dataset.sig !== bodySig) {
          const prevScrolls = Array.from(bodyEl.querySelectorAll('.code-box')).map((b) => b.scrollTop);
          bodyEl.innerHTML = `
            ${inputStr ? `<div class="code-label">参数</div><pre class="code-box">${escapeHtml(inputStr)}</pre>` : ''}
            ${resultEv ? `<div class="code-label">${resultEv.isError ? '错误输出' : '返回结果'}</div><pre class="code-box">${escapeHtml(resultStr)}</pre>` : ''}
          `;
          bodyEl.dataset.sig = bodySig;
          Array.from(bodyEl.querySelectorAll('.code-box')).forEach((b, i) => {
            if (prevScrolls[i]) b.scrollTop = prevScrolls[i];
          });
        }
        registerNode(nodeKey, card);
        continue;
      }

      // ----- Workflow card with progress + worker chips -----
      if (ev.name === 'Workflow') {
        const nodeKey = `${idPrefix}:workflow:${ev.seq}`;
        const isOpen = state.expandedTools.has(stateKey);
        const workers = subagents.filter(
          (s) =>
            s &&
            s.kind === 'workflow' &&
            ((ev.workflowId && s.workflowId === ev.workflowId) ||
              (ev.toolUseId && s.parentToolUseId === ev.toolUseId))
        );
        const wfName =
          ev.workflowName ||
          ev.input?.meta?.name ||
          ev.input?.meta?.description ||
          ev.input?.name ||
          ev.summary ||
          'Workflow';
        const completed = workers.filter((s) => s.status === 'completed').length;
        const failed = workers.filter((s) => s.status === 'failed').length;
        const running = workers.filter((s) => s.status === 'running').length;
        const total = workers.length;
        const phases = Array.from(new Set(workers.map((s) => s.phase).filter(Boolean)));
        const progressText = total
          ? `${completed}/${total} 完成${running ? ` · ${running} 运行中` : ''}${failed ? ` · ${failed} 失败` : ''}`
          : ev.workflowId
          ? '工作流启动中...'
          : '等待工作流输出...';
        const pct = total ? Math.round((completed / total) * 100) : 0;
        const wfSig = uiSimpleHash(
          JSON.stringify({
            wfName,
            progressText,
            pct,
            phases,
            workers: workers.map((s) => [s.id, s.title, s.status, s.phase, s.agentType]),
            isOpen,
            bodySig,
          })
        );
        let card = nodes.get(nodeKey);
        if (!card) {
          card = document.createElement('div');
          card.className = 'ev-tool ev-subagent-card workflow-card';
          card.innerHTML = `
            <div class="ev-tool-head">
              <div class="ev-tool-left">
                <span class="tool-badge">🧩 Workflow</span>
                <span class="tool-summary"></span>
              </div>
              <div class="ev-tool-right">
                <span class="tool-status" style="font-size:11px;"></span>
                <span class="tool-arrow" style="font-size:11px;color:var(--text-tertiary);"></span>
              </div>
            </div>
            <div class="wf-card-body">
              <div class="wf-progress-row">
                <div class="wf-progress-track"><div class="wf-progress-fill"></div></div>
                <span class="wf-progress-text"></span>
              </div>
              <div class="wf-phases"></div>
              <div class="wf-workers"></div>
            </div>
            <div class="ev-tool-body"></div>
          `;
          card.querySelector('.ev-tool-head').addEventListener('click', () => {
            if (state.expandedTools.has(stateKey)) state.expandedTools.delete(stateKey);
            else state.expandedTools.add(stateKey);
            renderTimeline();
          });
          appendNode(card);
        }
        card.classList.toggle('open', isOpen);
        card.classList.toggle('error', Boolean(resultEv?.isError));
        card.classList.toggle('running', running > 0);
        const sumEl = card.querySelector('.tool-summary');
        const statusEl = card.querySelector('.tool-status');
        const arrowEl = card.querySelector('.tool-arrow');
        sumEl.textContent = wfName;
        sumEl.title = wfName;
        statusEl.textContent = failed ? '❌' : running > 0 || !total ? '⏳' : '✓';
        statusEl.style.color = failed ? 'var(--danger)' : 'var(--text-tertiary)';
        arrowEl.textContent = isOpen ? '▾' : '▸';
        if (card.dataset.wfSig !== wfSig) {
          card.dataset.wfSig = wfSig;
          const fill = card.querySelector('.wf-progress-fill');
          if (fill) fill.style.width = `${pct}%`;
          const pText = card.querySelector('.wf-progress-text');
          if (pText) pText.textContent = progressText;
          const phasesEl = card.querySelector('.wf-phases');
          if (phasesEl) {
            phasesEl.innerHTML = phases
              .map((p) => `<span class="wf-phase-chip">${escapeHtml(p)}</span>`)
              .join('');
          }
          const workersEl = card.querySelector('.wf-workers');
          if (workersEl) {
            workersEl.innerHTML = workers.length
              ? workers
                  .map((s) => {
                    const sm = subagentStatusMeta(s);
                    const title = s.title || s.agentId || 'worker';
                    return `<button type="button" class="wf-worker-chip ${sm.cls}" data-sub-id="${escapeHtml(s.id)}" title="${escapeHtml(title)}">
                      <span class="wf-worker-status">${sm.icon}</span>
                      <span class="wf-worker-title">${escapeHtml(title)}</span>
                      ${s.phase ? `<span class="wf-worker-phase">${escapeHtml(s.phase)}</span>` : ''}
                    </button>`;
                  })
                  .join('')
              : '<span class="wf-workers-empty">等待 worker 启动...</span>';
            workersEl.querySelectorAll('[data-sub-id]').forEach((btn) => {
              btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const sid = btn.getAttribute('data-sub-id');
                if (sid && runId) openSubagentView(runId, sid);
              });
            });
          }
          const bodyEl = card.querySelector('.ev-tool-body');
          if (bodyEl && bodyEl.dataset.sig !== bodySig) {
            bodyEl.innerHTML = `
              ${inputStr ? `<div class="code-label">参数</div><pre class="code-box">${escapeHtml(inputStr)}</pre>` : ''}
              ${resultEv ? `<div class="code-label">${resultEv.isError ? '错误输出' : '返回结果'}</div><pre class="code-box">${escapeHtml(resultStr)}</pre>` : ''}
            `;
            bodyEl.dataset.sig = bodySig;
          }
        }
        registerNode(nodeKey, card);
        continue;
      }

      // ----- Generic tool card -----
      const nodeKey = `${idPrefix}:tool:${ev.seq}`;
      const isOpen = state.expandedTools.has(stateKey);
      const icon = TOOL_ICONS[ev.name] || '🔧';
      const statusMark = !ev.done
        ? '⏳'
        : resultEv
        ? resultEv.isError
          ? '❌'
          : '✓'
        : runStatus === 'running'
        ? '⏳'
        : '✓';

      let card = nodes.get(nodeKey);
      if (!card) {
        card = document.createElement('div');
        card.className = 'ev-tool';
        card.innerHTML = `
          <div class="ev-tool-head">
            <div class="ev-tool-left">
              <span class="tool-badge"></span>
              <span class="tool-summary"></span>
            </div>
            <div class="ev-tool-right">
              <button class="open-file-btn" style="display:none;" title="在 Antigravity 中打开文件">打开</button>
              <span class="tool-status" style="font-size:11px;"></span>
              <span class="tool-arrow" style="font-size:11px;color:var(--text-tertiary);"></span>
            </div>
          </div>
          <div class="ev-tool-body"></div>
        `;
        card.querySelector('.open-file-btn').addEventListener('click', (e) => {
          e.stopPropagation();
          const fp = card.dataset.filePath;
          if (fp) openWorkspaceFile(fp);
        });
        card.querySelector('.ev-tool-head').addEventListener('click', () => {
          if (state.expandedTools.has(stateKey)) state.expandedTools.delete(stateKey);
          else state.expandedTools.add(stateKey);
          renderTimeline();
        });
        appendNode(card);
      }

      card.classList.toggle('open', isOpen);
      card.classList.toggle('error', Boolean(resultEv?.isError));
      card.dataset.filePath = ev.filePath || '';

      const badgeEl = card.querySelector('.tool-badge');
      const sumEl = card.querySelector('.tool-summary');
      const openBtn = card.querySelector('.open-file-btn');
      const statusEl = card.querySelector('.tool-status');
      const arrowEl = card.querySelector('.tool-arrow');
      const bodyEl = card.querySelector('.ev-tool-body');

      badgeEl.textContent = `${icon} ${ev.name}`;
      sumEl.textContent = ev.summary || '';
      sumEl.title = ev.summary || '';
      openBtn.style.display = ev.filePath ? 'inline-block' : 'none';
      statusEl.textContent = statusMark;
      statusEl.style.color = resultEv?.isError ? 'var(--danger)' : 'var(--text-tertiary)';
      arrowEl.textContent = isOpen ? '▾' : '▸';

      if (bodyEl.dataset.sig !== bodySig) {
        const prevScrolls = Array.from(bodyEl.querySelectorAll('.code-box')).map((b) => b.scrollTop);
        bodyEl.innerHTML = `
          ${inputStr ? `<div class="code-label">参数</div><pre class="code-box">${escapeHtml(inputStr)}</pre>` : ''}
          ${resultEv ? `<div class="code-label">${resultEv.isError ? '错误输出' : '返回结果'}</div><pre class="code-box">${escapeHtml(resultStr)}</pre>` : ''}
        `;
        bodyEl.dataset.sig = bodySig;
        Array.from(bodyEl.querySelectorAll('.code-box')).forEach((b, i) => {
          if (prevScrolls[i]) b.scrollTop = prevScrolls[i];
        });
      }
      registerNode(nodeKey, card);
      continue;
    }

    if (ev.kind === 'text') {
      const nodeKey = `${idPrefix}:text:${ev.seq}`;
      const text = ev.text || '';
      let div = nodes.get(nodeKey);
      if (!div) {
        div = document.createElement('div');
        div.className = 'ev-text';
        appendNode(div);
      }
      if (div.dataset.textLen !== String(text.length)) {
        div.innerHTML = renderSimpleMarkdown(text);
        div.dataset.textLen = String(text.length);
      }
      registerNode(nodeKey, div);
      continue;
    }

    if (ev.kind === 'stderr') {
      const nodeKey = `${idPrefix}:stderr:${ev.seq}`;
      let div = nodes.get(nodeKey);
      if (!div) {
        div = document.createElement('div');
        div.className = 'ev-stderr';
        div.textContent = ev.text || '';
        appendNode(div);
      }
      registerNode(nodeKey, div);
      continue;
    }

    if (ev.kind === 'result') {
      const nodeKey = `${idPrefix}:result:${ev.seq}`;
      let div = nodes.get(nodeKey);
      if (!div) {
        div = document.createElement('div');
        div.className = 'ev-result' + (ev.isError ? ' error' : '');
        div.innerHTML = `
          <span>${ev.isError ? '❌ ' : '✅ '}${escapeHtml(ev.text || (ev.isError ? '执行失败' : '已完成'))}</span>
          <span>${ev.numTurns || 0} 轮 · ${formatDuration(ev.durationMs)}</span>
        `;
        appendNode(div);
      }
      registerNode(nodeKey, div);
    }
  }
}

let renderedThreadRunIds = new Set();
let renderedEmpty = false;
let renderedSubViewKey = '';
const timelineNodes = new Map();

function hideSubagentBar() {
  if (!els.subagentBar) return;
  els.subagentBar.style.display = 'none';
  els.subagentBar.innerHTML = '';
}

function renderSubagentTimeline(run, sub) {
  const viewKey = `sub:${run.id}:${sub.id}`;
  const switched = renderedSubViewKey !== viewKey;
  if (switched) {
    renderedSubViewKey = viewKey;
    timelineNodes.clear();
    els.timeline.innerHTML = '';
    renderedEmpty = false;
    renderedThreadRunIds = new Set();
    state.stickToBottom = true;
  }
  renderSubagentBar(run, sub);

  const seenKeys = new Set();
  const orderedKeys = [];
  const registerNode = (key, node) => {
    seenKeys.add(key);
    orderedKeys.push(key);
    timelineNodes.set(key, node);
  };
  const appendNode = (node) => els.timeline.appendChild(node);

  if (!Array.isArray(sub.events) || !sub.events.length) {
    const emptyKey = `${viewKey}:empty`;
    let div = timelineNodes.get(emptyKey);
    if (!div) {
      div = document.createElement('div');
      div.className = 'subagent-empty';
      div.textContent =
        sub.status === 'running'
          ? '子线程正在启动，等待输出...'
          : '该子线程没有记录到事件输出。';
      els.timeline.appendChild(div);
    }
    registerNode(emptyKey, div);
  } else {
    renderEventStream({
      events: sub.events,
      idPrefix: viewKey,
      runStatus: sub.status,
      nodes: timelineNodes,
      registerNode,
      appendNode,
      subagents: Array.isArray(run.subagents) ? run.subagents : [],
      isSubagentView: true,
      runId: run.id,
    });
  }

  if (sub.resultText && !(sub.events || []).some((e) => e.kind === 'text')) {
    const resKey = `${viewKey}:resultText`;
    let div = timelineNodes.get(resKey);
    if (!div) {
      div = document.createElement('div');
      div.className = 'ev-text';
      els.timeline.appendChild(div);
    }
    if (div.dataset.textLen !== String(sub.resultText.length)) {
      div.innerHTML = renderSimpleMarkdown(sub.resultText);
      div.dataset.textLen = String(sub.resultText.length);
    }
    registerNode(resKey, div);
  }

  for (const [k, node] of timelineNodes) {
    if (!seenKeys.has(k)) {
      node.remove();
      timelineNodes.delete(k);
    }
  }
  for (let i = 0; i < orderedKeys.length; i++) {
    const node = timelineNodes.get(orderedKeys[i]);
    if (node && els.timeline.children[i] !== node) {
      els.timeline.insertBefore(node, els.timeline.children[i] || null);
    }
  }
  if (state.stickToBottom) {
    els.timeline.scrollTop = els.timeline.scrollHeight;
  }
  renderTimelineNav();
  updateScrollToBottomBtn();
}

function renderTimeline() {
  const thread = getActiveThread();
  if (state.subagentView) {
    const targetRun =
      thread?.runs?.find((r) => r.id === state.subagentView.runId) ||
      (state.activeRun && state.activeRun.id === state.subagentView.runId
        ? state.activeRun
        : null);
    const sub = targetRun
      ? (targetRun.subagents || []).find((s) => s.id === state.subagentView.subagentId)
      : null;
    if (targetRun && sub) {
      renderSubagentTimeline(targetRun, sub);
      return;
    }
    state.subagentView = null;
  }
  renderedSubViewKey = '';
  hideSubagentBar();
  if (!thread || !thread.runs.length) {
    if (!renderedEmpty) {
      renderedEmpty = true;
      renderedThreadRunIds = new Set();
      timelineNodes.clear();
      els.timeline.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon"><svg viewBox="10 10 108 108" width="48" height="48" fill="none" xmlns="http://www.w3.org/2000/svg"><defs><clipPath id="emp-c"><rect x="12" y="12" width="104" height="104" rx="26"/></clipPath><clipPath id="emp-l"><polygon points="12,12 80,12 48,116 12,116"/></clipPath><clipPath id="emp-r"><polygon points="80,12 116,12 116,116 48,116"/></clipPath><linearGradient id="emp-bc" x1="12" y1="12" x2="72" y2="108" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#D97757" stop-opacity="0.26"/><stop offset="100%" stop-color="#D97757" stop-opacity="0.11"/></linearGradient><linearGradient id="emp-bx" x1="56" y1="20" x2="116" y2="116" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#38BDF8" stop-opacity="0.12"/><stop offset="100%" stop-color="#0EA5E9" stop-opacity="0.28"/></linearGradient><linearGradient id="emp-fc" x1="0" y1="0" x2="24" y2="24" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#EE8864"/><stop offset="100%" stop-color="#CB5E3B"/></linearGradient><linearGradient id="emp-fx" x1="0" y1="0" x2="24" y2="24" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#38BDF8"/><stop offset="55%" stop-color="#0EA5E9"/><stop offset="100%" stop-color="#0284C7"/></linearGradient><linearGradient id="emp-sl" x1="78" y1="14" x2="50" y2="114" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#E6825F" stop-opacity="0.82"/><stop offset="50%" stop-color="#94A3B8" stop-opacity="0.65"/><stop offset="100%" stop-color="#0EA5E9" stop-opacity="0.85"/></linearGradient><linearGradient id="emp-bd" x1="12" y1="12" x2="116" y2="116" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#E6825F" stop-opacity="0.74"/><stop offset="50%" stop-color="#94A3B8" stop-opacity="0.40"/><stop offset="100%" stop-color="#0EA5E9" stop-opacity="0.78"/></linearGradient></defs><g clip-path="url(#emp-c)"><g clip-path="url(#emp-l)"><rect x="12" y="12" width="104" height="104" fill="url(#emp-bc)"/></g><g clip-path="url(#emp-r)"><rect x="12" y="12" width="104" height="104" fill="url(#emp-bx)"/></g><line x1="80" y1="12" x2="48" y2="116" stroke="url(#emp-sl)" stroke-width="2.5" stroke-linecap="round"/><g transform="translate(19,23.5) scale(1.90)"><path d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z" fill="url(#emp-fc)" fill-rule="nonzero"/></g><g transform="translate(63.5,59) scale(1.90)"><path d="M13.798 23.976a5.7 5.7 0 0 1-2.26-.456 6.1 6.1 0 0 1-1.903-1.27 5.7 5.7 0 0 1-1.88.311 5.75 5.75 0 0 1-2.95-.79 6.2 6.2 0 0 1-2.188-2.159q-.81-1.366-.809-3.045 0-.695.19-1.51a6.4 6.4 0 0 1-1.475-2.038A5.95 5.95 0 0 1 0 10.573Q0 9.278.547 8.08q.547-1.2 1.523-2.062a5.5 5.5 0 0 1 2.307-1.223A5.7 5.7 0 0 1 5.472 2.35 6.1 6.1 0 0 1 7.565.623 5.8 5.8 0 0 1 10.206 0q1.19 0 2.26.456a6.1 6.1 0 0 1 1.903 1.27 5.7 5.7 0 0 1 1.88-.311q1.594 0 2.95.79a6 6 0 0 1 2.165 2.159q.832 1.366.832 3.045 0 .695-.19 1.51a6.3 6.3 0 0 1 1.475 2.062q.523 1.15.523 2.422a5.9 5.9 0 0 1-.547 2.493q-.547 1.2-1.546 2.086a5.4 5.4 0 0 1-2.284 1.199 5.56 5.56 0 0 1-1.118 2.445 5.9 5.9 0 0 1-2.07 1.727 5.8 5.8 0 0 1-2.64.623m-5.876-2.997q1.19 0 2.07-.504l4.472-2.589a.53.53 0 0 0 .238-.455v-2.062L8.945 18.7a.96.96 0 0 1-1.047 0l-4.496-2.613a.7.7 0 0 1-.024.168v.287q0 1.224.571 2.254a4.24 4.24 0 0 0 1.642 1.583q1.047.6 2.331.599m.238-3.908a.6.6 0 0 0 .262.072q.118 0 .238-.072l1.784-1.031-5.734-3.357q-.522-.312-.523-.935V6.545a4.3 4.3 0 0 0-1.903 1.63 4.25 4.25 0 0 0-.714 2.398q0 1.176.595 2.254.594 1.08 1.546 1.63zm5.638 5.323q1.26 0 2.284-.576a4.3 4.3 0 0 0 1.618-1.582q.595-1.008.595-2.254v-5.179a.47.47 0 0 0-.238-.431l-1.808-1.055v6.689q0 .624-.524.935l-4.496 2.613a4.3 4.3 0 0 0 2.57.84m.904-8.776v-3.26l-2.688-1.535-2.712 1.535v3.26l2.712 1.535zM7.756 5.97q0-.623.523-.935l4.496-2.613a4.3 4.3 0 0 0-2.569-.84q-1.26 0-2.284.576A4.3 4.3 0 0 0 6.304 3.74q-.57 1.008-.57 2.254v5.155q0 .287.237.455l1.785 1.055zM19.84 17.43a4.16 4.16 0 0 0 1.88-1.63 4.33 4.33 0 0 0 .713-2.397q0-1.176-.595-2.254-.594-1.08-1.546-1.63l-4.449-2.59q-.143-.096-.261-.072a.46.46 0 0 0-.238.072L13.56 7.936l5.758 3.38a.9.9 0 0 1 .38.384q.143.216.143.528zM15.059 5.25q.524-.335 1.047 0l4.52 2.662V7.48q0-1.15-.57-2.181A4.14 4.14 0 0 0 18.46 3.62q-1.023-.623-2.379-.623-1.19 0-2.07.503L9.54 6.09a.53.53 0 0 0-.238.455v2.062z" fill="url(#emp-fx)"/></g></g><rect x="13" y="13" width="102" height="102" rx="25" stroke="url(#emp-bd)" stroke-width="2.2"/></svg></div>
          <h3>agy-Claude/Codex 实时协作面板</h3>
          <p>在设置顶部切换 Claude Code / Codex 引擎，各自独立保存模型、推理强度与权限模式；Antigravity 派发的任务会在这里实时流式展示思考与每一步工具调用。</p>
        </div>
      `;
    }
    renderTimelineNav();
    updateScrollToBottomBtn();
    return;
  }

  hydrateThreadRuns(thread);

  const wasAtBottom = state.stickToBottom;
  const hasOverlap = !renderedEmpty && thread.runs.some((r) => renderedThreadRunIds.has(r.id));
  const switchedThread = !hasOverlap;
  if (switchedThread) {
    renderedEmpty = false;
    timelineNodes.clear();
    els.timeline.innerHTML = '';
  }
  renderedThreadRunIds = new Set(thread.runs.map((r) => r.id));

  const seenKeys = new Set();
  const orderedKeys = [];
  const registerNode = (key, node) => {
    seenKeys.add(key);
    orderedKeys.push(key);
    timelineNodes.set(key, node);
  };

  for (let turnIdx = 0; turnIdx < thread.runs.length; turnIdx++) {
    const run = thread.runs[turnIdx];
    const hasFull = Array.isArray(run.events);

    // 1. Prompt Card (in-place per turn)
    const promptKey = `${run.id}:prompt`;
    const promptText = typeof run.prompt === 'string' && run.prompt.length ? run.prompt : run.title || '';
    const isLong = promptText.length > 260;
    const isPromptOpen = state.expandedPrompts.has(run.id);
    let promptCard = timelineNodes.get(promptKey);
    const promptSig = `${promptText.length}:${Array.isArray(run.attachments) ? run.attachments.length : 0}`;
    if (!promptCard || promptCard.dataset.sig !== promptSig) {
      const existed = Boolean(promptCard);
      if (!promptCard) {
        promptCard = document.createElement('div');
      }
      promptCard.className = 'prompt-card' + (run.source === 'antigravity' ? ' antigravity' : '');
      promptCard.dataset.sig = promptSig;
      const atts = Array.isArray(run.attachments) ? run.attachments : [];
      const attsHtml = atts.length
        ? `<div class="prompt-attachments">${atts
            .map(
              (a) =>
                `<span class="chip clickable file-chip" data-open-att="${escapeHtml(a.path)}" title="${escapeHtml(a.path)}">${a.kind === 'upload' ? (a.isImage ? '🖼️' : '📎') : a.isDir ? '📁' : '📄'} ${escapeHtml(a.relPath || a.name)}</span>`
            )
            .join('')}</div>`
        : '';
      const promptBodyHtml =
        run.source === 'antigravity'
          ? escapeHtml(promptText)
          : renderCommandHighlightedHtml(promptText, { allowDollar: (run.provider || 'claude') === 'codex' });
      promptCard.innerHTML = `
        <div class="prompt-head">
          <span class="prompt-head-title">${run.source === 'antigravity' ? `${ANTIGRAVITY_ICON_SVG}<span>Antigravity 派发任务单</span>` : '👤 你的指令'}</span>
          <span>${formatTime(run.createdAt)}</span>
        </div>
        <div class="prompt-body ${isPromptOpen || !isLong ? 'expanded' : ''}">${promptBodyHtml}</div>
        ${attsHtml}
        ${isLong ? `<button class="link-btn" data-toggle-prompt="1">${isPromptOpen ? '收起任务单' : '展开完整任务单'}</button>` : ''}
      `;
      promptCard.querySelectorAll('[data-open-att]').forEach((chip) => {
        chip.addEventListener('click', () => openWorkspaceFile(chip.getAttribute('data-open-att')));
      });
      const toggleBtn = promptCard.querySelector('[data-toggle-prompt]');
      if (toggleBtn) {
        toggleBtn.addEventListener('click', () => {
          if (state.expandedPrompts.has(run.id)) state.expandedPrompts.delete(run.id);
          else state.expandedPrompts.add(run.id);
          renderTimeline();
        });
      }
      if (!existed) els.timeline.appendChild(promptCard);
    } else {
      const bodyEl = promptCard.querySelector('.prompt-body');
      if (bodyEl) bodyEl.classList.toggle('expanded', isPromptOpen || !isLong);
      const toggleBtn = promptCard.querySelector('[data-toggle-prompt]');
      if (toggleBtn) toggleBtn.textContent = isPromptOpen ? '收起任务单' : '展开完整任务单';
    }
    registerNode(promptKey, promptCard);

    if (!hasFull) {
      const loadKey = `${run.id}:loading`;
      let div = timelineNodes.get(loadKey);
      if (!div) {
        div = document.createElement('div');
        div.className = 'turn-loading';
        div.textContent = '正在加载该轮历史输出…';
        els.timeline.appendChild(div);
      }
      registerNode(loadKey, div);
      continue;
    }

    renderEventStream({
      events: run.events || [],
      idPrefix: run.id,
      runStatus: run.status,
      nodes: timelineNodes,
      registerNode,
      appendNode: (node) => els.timeline.appendChild(node),
      subagents: Array.isArray(run.subagents)
        ? run.subagents
        : run.id === state.activeRun?.id
        ? state.activeRun?.subagents || []
        : [],
      isSubagentView: false,
      runId: run.id,
    });
  }

  // Remove any stale nodes no longer in current thread
  for (const [k, node] of timelineNodes) {
    if (!seenKeys.has(k)) {
      node.remove();
      timelineNodes.delete(k);
    }
  }

  // Keep DOM strictly in chronological thread order (handles async hydration of earlier turns)
  for (let i = 0; i < orderedKeys.length; i++) {
    const node = timelineNodes.get(orderedKeys[i]);
    if (node && els.timeline.children[i] !== node) {
      els.timeline.insertBefore(node, els.timeline.children[i] || null);
    }
  }

  if (wasAtBottom && switchedThread) {
    els.timeline.scrollTop = els.timeline.scrollHeight;
  } else if (wasAtBottom && !els.timeline.querySelector('.ev-thinking.open:hover, .ev-tool.open:hover')) {
    els.timeline.scrollTop = els.timeline.scrollHeight;
  }
  renderTimelineNav();
  updateScrollToBottomBtn();
}

// ---------------------------------------------------------------------------
// Right-side Antigravity-style quick-jump scrubber rail
// ---------------------------------------------------------------------------

let navItems = [];
let navTickEls = [];
let navRenderedSig = '';
let navHoverIdx = -1;

function navSnippet(text, fallback = '') {
  const clean = String(text || '')
    .replace(/[`*_#>\r]+/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  if (!clean) return fallback;
  return clean.length > 52 ? clean.slice(0, 52) + '…' : clean;
}

function collectTimelineNavItems(thread) {
  if (!thread || !thread.runs.length) return [];
  return thread.runs.map((r) => {
    const rawText = r.title || r.prompt || '';
    return {
      key: `run:${r.id}`,
      nodeKey: `${r.id}:prompt`,
      runId: r.id,
      title: navSnippet(rawText, r.source === 'antigravity' ? 'Antigravity 派发任务单' : '你的指令'),
      ts: r.createdAt || 0,
    };
  });
}

function setTimelineNavHover(idx) {
  navHoverIdx = idx;
  if (!els.timelineNav || !els.timelineNavTooltip) return;

  for (let i = 0; i < navTickEls.length; i++) {
    const el = navTickEls[i];
    if (idx < 0) {
      el.removeAttribute('data-wave');
    } else {
      const dist = Math.abs(i - idx);
      if (dist <= 2) el.dataset.wave = String(dist);
      else el.removeAttribute('data-wave');
    }
  }

  if (idx < 0 || !navItems[idx] || !navTickEls[idx]) {
    els.timelineNavTooltip.classList.remove('show');
    return;
  }

  const item = navItems[idx];
  const timeStr = formatTime(item.ts);
  els.timelineNavTipTitle.textContent = item.title;
  els.timelineNavTipMeta.textContent = `#${idx + 1}${timeStr ? ` · ${timeStr}` : ''}`;
  els.timelineNavTooltip.classList.add('show');

  const stageRect = els.timelineStage.getBoundingClientRect();
  const tickRect = navTickEls[idx].getBoundingClientRect();
  const tipH = els.timelineNavTooltip.offsetHeight || 44;
  const centerY = tickRect.top + tickRect.height / 2 - stageRect.top;
  const clampedTop = Math.max(8, Math.min(stageRect.height - tipH - 8, centerY - tipH / 2));
  els.timelineNavTooltip.style.top = `${Math.round(clampedTop)}px`;
}

function updateActiveTimelineNavTick() {
  if (!navTickEls.length || !els.timeline) return;
  const scroller = els.timeline;
  const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 24;
  const pivot = scroller.scrollTop + Math.min(140, scroller.clientHeight * 0.35);

  let activeIdx = 0;
  for (let i = 0; i < navItems.length; i++) {
    const node = timelineNodes.get(navItems[i].nodeKey);
    if (node && node.offsetTop <= pivot) {
      activeIdx = i;
    }
  }
  if (atBottom && navItems.length > 0) activeIdx = navItems.length - 1;

  for (let i = 0; i < navTickEls.length; i++) {
    navTickEls[i].classList.toggle('is-active', i === activeIdx);
  }
}

function jumpToTimelineNavItem(item) {
  if (!item || !item.nodeKey) return;
  const target = timelineNodes.get(item.nodeKey);
  if (!target) return;
  state.stickToBottom = false;
  const top = Math.max(0, target.offsetTop - 12);
  els.timeline.scrollTop = top;
  updateActiveTimelineNavTick();
  updateScrollToBottomBtn();
  target.classList.remove('tnav-flash');
  void target.offsetWidth;
  target.classList.add('tnav-flash');
  setTimeout(() => target.classList.remove('tnav-flash'), 950);
}

function renderTimelineNav() {
  if (!els.timelineStage || !els.timelineNav) return;
  const thread = getActiveThread();
  const nextItems = state.subagentView ? [] : collectTimelineNavItems(thread);

  if (!thread || !nextItems.length) {
    els.timelineStage.classList.remove('has-nav');
    if (navRenderedSig !== '') {
      navRenderedSig = '';
      navItems = [];
      navTickEls = [];
      els.timelineNav.innerHTML = '';
      setTimelineNavHover(-1);
    }
    return;
  }

  els.timelineStage.classList.add('has-nav');
  els.timelineNav.classList.toggle('dense', nextItems.length > 20);

  const sig = `${thread.key}|${nextItems.map((it) => `${it.key}:${it.title}`).join('|')}`;
  navItems = nextItems;
  if (sig !== navRenderedSig) {
    navRenderedSig = sig;
    const prevHover = navHoverIdx;
    els.timelineNav.innerHTML = '';
    navTickEls = nextItems.map((it, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tnav-tick';
      btn.setAttribute('aria-label', `#${idx + 1} ${it.title}`);
      btn.innerHTML = '<span class="tnav-bar"></span>';
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        jumpToTimelineNavItem(navItems[idx]);
      });
      btn.addEventListener('focus', () => setTimelineNavHover(idx));
      btn.addEventListener('blur', () => {
        if (navHoverIdx === idx) setTimelineNavHover(-1);
      });
      els.timelineNav.appendChild(btn);
      return btn;
    });
    if (prevHover >= 0 && prevHover < navTickEls.length) {
      setTimelineNavHover(prevHover);
    } else {
      setTimelineNavHover(-1);
    }
  }
  updateActiveTimelineNavTick();
}

els.timelineNav?.addEventListener('mousemove', (e) => {
  if (!navTickEls.length) return;
  let closest = -1;
  let bestDist = Infinity;
  for (let i = 0; i < navTickEls.length; i++) {
    const r = navTickEls[i].getBoundingClientRect();
    const d = Math.abs(e.clientY - (r.top + r.height / 2));
    if (d < bestDist) {
      bestDist = d;
      closest = i;
    }
  }
  if (closest !== navHoverIdx) setTimelineNavHover(closest);
});

els.timelineNav?.addEventListener('mouseleave', () => {
  setTimelineNavHover(-1);
});

function renderAll() {
  renderEngineChrome();
  updateLiveClock();
  renderControls();
  renderHistoryDrawer();
  renderSettingsDrawer();
  renderRunStrip();
  renderTimeline();
  renderInteractionSheet();
  if (state.openPopover === 'slash') {
    renderSlashList();
  }
}

// ---------------------------------------------------------------------------
// Engine switching, Actions, Uploads, Workspace Context, Slash Skills & Polling
// ---------------------------------------------------------------------------

async function switchProvider(nextProvider, { focusRunId = null, silent = false } = {}) {
  const target = PROVIDERS[nextProvider] ? nextProvider : 'claude';
  if (state.switchingProvider) return;
  if (!focusRunId && target === state.activeProvider) return;

  resetPromptHistoryNav();
  state.switchingProvider = true;
  // Engine switch is a deliberate view change; ignore responses issued before it.
  const epoch = ++state.viewEpoch;
  renderEngineChrome();
  try {
    const saved = await callServer('app_save_config', { activeProvider: target });
    applyConfigResponse(saved);

    const runId = focusRunId || state.latestRunIds?.[target] || null;
    state.isNewDraft = !runId;
    state.activeRun = null;
    state.selectedRunId = runId;
    state.subagentView = null;
    state.filesExpanded = false;
    state.filesExpandedRunId = null;
    state.subagentsExpanded = false;
    state.subagentsExpandedRunId = null;
    if (runId) {
      const payload = await callServer('app_get_state', { selectedRunId: runId });
      applyPayload(payload, { expectedEpoch: epoch });
    } else {
      renderAll();
    }
    await refreshSkills(false);
    if (!silent) {
      showToast(target === 'codex' ? '已切换至 Codex' : '已切换至 Claude Code');
    }
  } catch (err) {
    showToast('切换引擎失败: ' + (err?.message || err));
  } finally {
    state.switchingProvider = false;
    renderEngineChrome();
  }
}

async function updateConfig(patch) {
  const res = await callServer('app_save_config', patch);
  applyConfigResponse(res);
}

let suppressOutsideClickUntil = 0;
let pendingUltraConfirm = null;

function openUltraFullAccessModal(pending) {
  pendingUltraConfirm = pending;
  closePopovers();
  if (!els.ultraFullAccessModal) return;
  els.ultraFullAccessModal.classList.add('open');
  els.ultraFullAccessModal.setAttribute('aria-hidden', 'false');
}

function closeUltraFullAccessModal({ revert = true } = {}) {
  if (!pendingUltraConfirm) return;
  const pending = pendingUltraConfirm;
  pendingUltraConfirm = null;
  if (els.ultraFullAccessModal) {
    els.ultraFullAccessModal.classList.remove('open');
    els.ultraFullAccessModal.setAttribute('aria-hidden', 'true');
  }
  if (revert && pending.source === 'effort') {
    state.config.effort = pending.prevEffort;
    if (pending.prevEffort === 'persistent') {
      effortSlider.setOverride({ id: 'persistent', label: effortLabel('persistent', 'codex') });
    } else {
      effortSlider.setOverride(null);
      effortSlider.update({ effortId: pending.prevEffort });
    }
    renderUltracodeState();
  }
}

els.btnUltraModalClose?.addEventListener('click', () => {
  closeUltraFullAccessModal({ revert: true });
});

els.ultraFullAccessModal?.addEventListener('click', (e) => {
  if (e.target === els.ultraFullAccessModal) {
    closeUltraFullAccessModal({ revert: true });
  }
});

els.btnUltraUseFullAccess?.addEventListener('click', async () => {
  const pending = pendingUltraConfirm;
  if (!pending) return;
  closeUltraFullAccessModal({ revert: false });
  if (pending.source === 'effort') {
    state.config.effort = pending.targetEffort;
    state.lastCodexSliderEffort = pending.targetEffort;
    effortSlider.setOverride(null);
    renderUltracodeState();
    await updateConfig({ effort: pending.targetEffort });
    showToast('推理强度: Ultra（完整访问权限）');
  } else {
    await updateConfig({ permissionMode: pending.targetMode });
    showToast(`权限模式: ${modeInfo(pending.targetMode).label}`);
  }
});

els.btnUltraContinue?.addEventListener('click', async () => {
  const pending = pendingUltraConfirm;
  if (!pending) return;
  closeUltraFullAccessModal({ revert: false });
  if (pending.source === 'effort') {
    state.config.effort = pending.targetEffort;
    state.lastCodexSliderEffort = pending.targetEffort;
    state.config.permissionMode = CODEX_RESTRICTED_DEFAULT_MODE;
    effortSlider.setOverride(null);
    renderUltracodeState();
    await updateConfig({
      effort: pending.targetEffort,
      permissionMode: CODEX_RESTRICTED_DEFAULT_MODE,
    });
    showToast(
      `已切换为 ${modeInfo(CODEX_RESTRICTED_DEFAULT_MODE).shortLabel} · 推理强度: Ultra`
    );
  } else {
    const kept = modeInfo(pending.prevMode);
    showToast(`保持受限权限: ${kept.shortLabel || kept.label}`);
  }
});

const effortSlider = createEffortSlider({
  rowEl: els.effortRow,
  containerEl: els.effortSliderWrap,
  valueEl: els.effortLabelText,
  levels: CLAUDE_EFFORTS,
  theme: 'claude',
  onSelect: async (item) => {
    if (
      state.activeProvider === 'codex' &&
      item.id === 'ultra' &&
      state.config.effort !== 'ultra' &&
      CODEX_FULL_ACCESS_MODES.has(state.config.permissionMode)
    ) {
      openUltraFullAccessModal({
        source: 'effort',
        prevEffort: state.config.effort,
        targetEffort: 'ultra',
        prevMode: state.config.permissionMode,
        targetMode: state.config.permissionMode,
      });
      return;
    }
    if (state.activeProvider === 'codex' && item.id !== 'persistent') {
      state.lastCodexSliderEffort = item.id;
    }
    effortSlider.setOverride(null);
    state.config.effort = item.id;
    renderUltracodeState();
    await updateConfig({ effort: item.id });
    showToast(`${providerDef().effortToast}: ${item.label}`);
  },
  onDragEnd: () => {
    suppressOutsideClickUntil = Date.now() + 180;
  },
  onOverrideClick: () => {
    if (state.activeProvider === 'codex' && state.config.effort === 'persistent' && els.chkCodexPersistent) {
      els.chkCodexPersistent.checked = false;
      els.chkCodexPersistent.dispatchEvent(new Event('change', { bubbles: true }));
    }
  },
});

function closePopovers() {
  state.openPopover = null;
  state.slashTriggeredByTyping = false;
  state.slashRange = null;
  state.mentionRange = null;
  els.modelPopover.classList.remove('open');
  els.modePopover.classList.remove('open');
  els.extraPopover.classList.remove('open');
  els.contextPopover.classList.remove('open');
  els.slashPopover.classList.remove('open');
  els.contextUsagePopover?.classList.remove('open');
  els.btnExtra.classList.remove('active');
  els.btnSlash.classList.remove('active');
  els.btnContextUsage?.classList.remove('active');
  effortSlider.setVisible(false);
}

function togglePopover(which) {
  if (state.openPopover === which) {
    closePopovers();
    return;
  }
  state.openPopover = which;
  if (which !== 'slash') {
    state.slashTriggeredByTyping = false;
    state.slashRange = null;
  }
  if (which !== 'context') {
    state.mentionRange = null;
  }
  els.modelPopover.classList.toggle('open', which === 'model');
  els.modePopover.classList.toggle('open', which === 'mode');
  els.extraPopover.classList.toggle('open', which === 'extra');
  els.contextPopover.classList.toggle('open', which === 'context');
  els.slashPopover.classList.toggle('open', which === 'slash');
  els.contextUsagePopover?.classList.toggle('open', which === 'usage');
  els.btnExtra.classList.toggle('active', which === 'extra' || which === 'context');
  els.btnSlash.classList.toggle('active', which === 'slash');
  els.btnContextUsage?.classList.toggle('active', which === 'usage');
  effortSlider.setVisible(which === 'model');
}

// ---- Local File Uploads (Picker, Paste, Drag & Drop) ----

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

async function uploadBrowserFiles(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  state.uploadingCount += files.length;
  syncSendBtnState();
  let uploaded = 0;

  for (const file of files) {
    try {
      if (file.size > 15 * 1024 * 1024) {
        showToast(`${file.name} 超过 15MB 限制`);
        continue;
      }
      const dataUrl = await readFileAsDataUrl(file);
      const res = await callServer('app_upload_file', {
        name: file.name || `paste_${Date.now()}.png`,
        mimeType: file.type || '',
        base64: dataUrl,
      });
      if (res?.file) {
        const entry = {
          ...res.file,
          previewUrl: res.file.isImage && file.size <= 4 * 1024 * 1024 ? dataUrl : null,
        };
        state.attachments.push(entry);
        uploaded += 1;
        renderAttachments();
      }
    } catch (err) {
      showToast(`上传失败 (${file.name}): ${err?.message || err}`);
    } finally {
      state.uploadingCount = Math.max(0, state.uploadingCount - 1);
      syncSendBtnState();
    }
  }

  if (uploaded > 0) {
    showToast(uploaded === 1 ? '已添加 1 个本地文件' : `已添加 ${uploaded} 个本地文件`);
  }
}

// ---- Workspace Context Picker ----

async function loadContextFiles(query = '', refresh = false) {
  state.contextLoading = true;
  renderContextList();
  try {
    if (state.config.followConversationCwd !== false) {
      await refreshHostWorkspace({ timeoutMs: 200 });
    }
    const res = await callServer('app_list_workspace_files', {
      cwd: getExplicitCwdArg(),
      query,
      refresh,
    });
    state.contextFiles = Array.isArray(res?.files) ? res.files : [];
    state.contextCwd = res?.cwd || getEffectiveCwd();
    state.contextActiveIdx = 0;
  } catch (err) {
    state.contextFiles = [];
    showToast('读取工作区文件失败: ' + (err?.message || err));
  } finally {
    state.contextLoading = false;
    renderContextList();
  }
}

function toggleContextAttachment(file) {
  resetPromptHistoryNav();
  const existing = state.attachments.find((a) => a.kind === 'context' && a.path === file.path);
  if (existing) {
    removeAttachment(existing.id);
    showToast(`已移除上下文: ${file.name}`);
  } else {
    state.attachments.push({
      id: `ctx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      kind: 'context',
      name: file.name,
      relPath: file.relPath,
      path: file.path,
      isDir: Boolean(file.isDir),
      isImage: Boolean(file.isImage),
    });
    renderAttachments();
    showToast(`已添加上下文: ${file.relPath || file.name}`);
  }

  if (state.mentionRange) {
    const { start, end } = state.mentionRange;
    const val = els.promptInput.value;
    els.promptInput.value = val.slice(0, start) + val.slice(end);
    els.promptInput.setSelectionRange(start, start);
    closePopovers();
    els.promptInput.focus();
    resizePromptInput();
    syncSendBtnState();
    return;
  }

  renderContextList();
}

function renderContextList() {
  els.contextCwdHint.textContent = state.contextCwd ? `工作区: ${state.contextCwd}` : '请先在设置中配置默认工作目录';
  els.contextCwdHint.title = state.contextCwd || '';

  if (state.contextLoading && state.contextFiles.length === 0) {
    els.contextList.innerHTML = `<div class="popover-empty">正在扫描工作区文件...</div>`;
    return;
  }
  if (state.contextFiles.length === 0) {
    els.contextList.innerHTML = `<div class="popover-empty">未找到匹配的文件或目录</div>`;
    return;
  }

  const attachedPaths = new Set(state.attachments.filter((a) => a.kind === 'context').map((a) => a.path));
  els.contextList.innerHTML = '';
  state.contextFiles.forEach((f, idx) => {
    const isSel = attachedPaths.has(f.path);
    const isAct = idx === state.contextActiveIdx;
    const div = document.createElement('div');
    div.className = 'popover-item' + (isSel ? ' selected' : '') + (isAct ? ' active' : '');
    const icon = f.isDir ? '📁' : f.isImage ? '🖼️' : '📄';
    const lastSlash = (f.relPath || '').lastIndexOf('/');
    const dirPart = lastSlash > 0 ? f.relPath.slice(0, lastSlash) : '';
    div.innerHTML = `
      <div style="min-width:0;flex:1;">
        <div class="ctx-path-line">
          <span style="flex-shrink:0;">${icon}</span>
          <span class="popover-item-title" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(f.name)}</span>
          ${dirPart ? `<span class="ctx-dir-hint">${escapeHtml(dirPart)}</span>` : ''}
        </div>
      </div>
      ${isSel ? '<span class="check-mark">✓</span>' : ''}
    `;
    div.addEventListener('mouseenter', () => {
      state.contextActiveIdx = idx;
      highlightListActive(els.contextList, idx, { scroll: false });
    });
    div.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleContextAttachment(f);
    });
    els.contextList.appendChild(div);
  });
}

function openContextPicker(initialQuery = '', mentionRange = null) {
  state.historyOpen = false;
  state.settingsOpen = false;
  renderHistoryDrawer();
  renderSettingsDrawer();
  state.openPopover = 'context';
  state.slashTriggeredByTyping = false;
  state.slashRange = null;
  state.mentionRange = mentionRange;
  els.modelPopover.classList.remove('open');
  els.modePopover.classList.remove('open');
  els.extraPopover.classList.remove('open');
  els.slashPopover.classList.remove('open');
  els.contextPopover.classList.add('open');
  effortSlider.setVisible(false);
  els.btnExtra.classList.add('active');
  els.btnSlash.classList.remove('active');

  els.contextSearchInput.value = initialQuery;
  loadContextFiles(initialQuery, false);
  if (!mentionRange) {
    setTimeout(() => els.contextSearchInput.focus(), 0);
  }
}

// ---- Slash Skills Popover ----

const SKILL_SOURCE_LABELS = {
  project: '项目',
  user: '用户',
  plugin: '插件',
  system: '系统',
  builtin: '内置',
};

function getFilteredSkills() {
  const q = (state.slashQuery || '').trim().toLowerCase();
  const list = Array.isArray(state.skills) ? state.skills : [];
  if (!q) return list;
  const scored = [];
  for (const s of list) {
    const nameL = (s.name || '').toLowerCase();
    const descL = (s.description || '').toLowerCase();
    let score = -1;
    if (nameL === q) score = 0;
    else if (nameL.startsWith(q)) score = 1;
    else if (nameL.includes(q)) score = 2;
    else if (descL.includes(q)) score = 3;
    if (score >= 0) scored.push({ s, score });
  }
  scored.sort((a, b) => a.score - b.score || a.s.name.localeCompare(b.s.name));
  return scored.map((x) => x.s);
}

function highlightListActive(container, idx, { scroll = true } = {}) {
  const items = container.querySelectorAll('.popover-item');
  items.forEach((el, i) => {
    const on = i === idx;
    el.classList.toggle('active', on);
    if (on && scroll) el.scrollIntoView({ block: 'nearest' });
  });
}

function renderSlashList() {
  const items = getFilteredSkills();
  if (state.slashActiveIdx >= items.length) {
    state.slashActiveIdx = Math.max(0, items.length - 1);
  }
  const prefix = state.slashPrefix || '/';
  els.slashHeaderTitle.textContent = state.slashQuery
    ? `可用 Skill · ${prefix}${state.slashQuery}`
    : `可用 Skill · ${providerDef().label}`;

  if (items.length === 0) {
    els.slashList.innerHTML = `<div class="popover-empty">没有匹配的 Skill</div>`;
    return;
  }

  els.slashList.innerHTML = '';
  items.forEach((skill, idx) => {
    const div = document.createElement('div');
    div.className = 'popover-item' + (idx === state.slashActiveIdx ? ' active' : '');
    const badgeLabel = SKILL_SOURCE_LABELS[skill.source] || skill.source || 'Skill';
    const badgeClass = skill.source === 'project' ? 'project' : skill.source === 'user' ? 'user' : '';
    div.innerHTML = `
      <div style="min-width:0;flex:1;">
        <div style="display:flex;align-items:center;gap:6px;">
          <span class="popover-item-title" style="font-family:var(--font-mono);color:var(--cmd-color);">${escapeHtml(skill.command)}</span>
          <span class="skill-source-badge ${badgeClass}">${escapeHtml(badgeLabel)}</span>
        </div>
        ${skill.description ? `<div class="popover-item-desc">${escapeHtml(skill.description)}</div>` : ''}
      </div>
    `;
    div.addEventListener('mouseenter', () => {
      state.slashActiveIdx = idx;
      highlightListActive(els.slashList, idx, { scroll: false });
    });
    div.addEventListener('mousedown', (e) => {
      // Prevent textarea blur before click executes
      e.preventDefault();
    });
    div.addEventListener('click', (e) => {
      e.stopPropagation();
      selectSkill(skill);
    });
    els.slashList.appendChild(div);
  });
}

async function refreshSkills(showNotice = false) {
  try {
    const res = await callServer('app_list_skills', {
      cwd: getExplicitCwdArg(),
      provider: state.activeProvider,
      refresh: showNotice,
    });
    if (Array.isArray(res?.skills)) {
      state.skills = res.skills;
      if (state.openPopover === 'slash') renderSlashList();
      if (showNotice) showToast(`已刷新 Skill 列表（共 ${state.skills.length} 项）`);
    }
  } catch (err) {
    if (showNotice) showToast('刷新 Skill 失败: ' + (err?.message || err));
  }
}

function selectSkill(skill) {
  if (!skill) return;
  resetPromptHistoryNav();
  if (skill.action === 'new') {
    if (state.slashRange) {
      const { start, end } = state.slashRange;
      const val = els.promptInput.value;
      els.promptInput.value = (val.slice(0, start) + val.slice(end)).trimStart();
      resizePromptInput();
    }
    closePopovers();
    els.btnNew.click();
    return;
  }

  const val = els.promptInput.value;
  const insertText = `${skill.command} `;
  let nextCursor;
  if (state.slashRange) {
    const { start, end } = state.slashRange;
    els.promptInput.value = val.slice(0, start) + insertText + val.slice(end);
    nextCursor = start + insertText.length;
  } else {
    const pos = els.promptInput.selectionStart ?? val.length;
    const prefix = pos > 0 && !/\s$/.test(val.slice(0, pos)) ? ' ' : '';
    els.promptInput.value = val.slice(0, pos) + prefix + insertText + val.slice(pos);
    nextCursor = pos + prefix.length + insertText.length;
  }

  closePopovers();
  resizePromptInput();
  syncSendBtnState();
  els.promptInput.focus();
  els.promptInput.setSelectionRange(nextCursor, nextCursor);
}

function detectSlashToken() {
  const el = els.promptInput;
  const pos = el.selectionStart ?? el.value.length;
  if (el.selectionEnd !== pos) return null;
  const before = el.value.slice(0, pos);
  // Codex skills use `$name`, while prompts/slash commands use `/name`; accept both.
  const m = before.match(/(^|\s)([\/$][^\s\/$]*)$/);
  if (!m) return null;
  const token = m[2];
  const start = pos - token.length;
  return { start, end: pos, query: token.slice(1), prefix: token[0] };
}

function detectAtToken() {
  const el = els.promptInput;
  const pos = el.selectionStart ?? el.value.length;
  if (el.selectionEnd !== pos) return null;
  const before = el.value.slice(0, pos);
  const m = before.match(/(^|\s)(@[^\s@]*)$/);
  if (!m) return null;
  const token = m[2];
  const start = pos - token.length;
  return { start, end: pos, query: token.slice(1) };
}

function syncInlineTriggers() {
  const slash = detectSlashToken();
  if (slash) {
    const queryChanged = state.slashQuery !== slash.query;
    state.slashQuery = slash.query;
    state.slashRange = { start: slash.start, end: slash.end };
    state.slashPrefix = slash.prefix || '/';
    state.slashTriggeredByTyping = true;
    if (queryChanged) state.slashActiveIdx = 0;

    if (state.openPopover !== 'slash') {
      state.historyOpen = false;
      state.settingsOpen = false;
      renderHistoryDrawer();
      renderSettingsDrawer();
      state.openPopover = 'slash';
      state.mentionRange = null;
      els.modelPopover.classList.remove('open');
      els.modePopover.classList.remove('open');
      els.extraPopover.classList.remove('open');
      els.contextPopover.classList.remove('open');
      els.slashPopover.classList.add('open');
      effortSlider.setVisible(false);
      els.btnExtra.classList.remove('active');
      els.btnSlash.classList.add('active');
      if (state.skills.length === 0) refreshSkills(false);
    }
    renderSlashList();
    return;
  }

  if (state.openPopover === 'slash' && state.slashTriggeredByTyping) {
    closePopovers();
  }

  const at = detectAtToken();
  if (at) {
    const range = { start: at.start, end: at.end };
    if (state.openPopover !== 'context' || !state.mentionRange) {
      openContextPicker(at.query, range);
    } else {
      state.mentionRange = range;
      els.contextSearchInput.value = at.query;
      clearTimeout(state.contextSearchTimer);
      state.contextSearchTimer = setTimeout(() => loadContextFiles(at.query, false), 110);
    }
    return;
  }

  if (state.openPopover === 'context' && state.mentionRange) {
    closePopovers();
  }
}

const SLASH_CMD_RE = /^(\/[A-Za-z0-9_\u4e00-\u9fff][A-Za-z0-9_.:\u4e00-\u9fff-]*)([,，。！？!?;；：)）\]】].*)?$/;
const DOLLAR_CMD_RE = /^(\$[A-Za-z_\u4e00-\u9fff][A-Za-z0-9_.:\u4e00-\u9fff-]*)([,，。！？!?;；：)）\]】].*)?$/;

function renderCommandHighlightedHtml(text, { activeTokenRange = null, allowDollar = false } = {}) {
  const str = String(text ?? '');
  if (!str) return '';
  let out = '';
  let lastIdx = 0;
  const wordRe = /\S+/g;
  let m;
  while ((m = wordRe.exec(str)) !== null) {
    const start = m.index;
    const word = m[0];
    const end = start + word.length;
    if (start > lastIdx) {
      out += escapeHtml(str.slice(lastIdx, start));
    }

    const isActiveBare =
      activeTokenRange &&
      activeTokenRange.start === start &&
      activeTokenRange.end === end &&
      (word === '/' || (allowDollar && word === '$'));

    let cmdPart = null;
    let tailPart = '';
    if (isActiveBare) {
      cmdPart = word;
    } else if (word[0] === '/' && word.indexOf('/', 1) === -1) {
      const sm = word.match(SLASH_CMD_RE);
      if (sm) {
        cmdPart = sm[1];
        tailPart = sm[2] || '';
      }
    } else if (allowDollar && word[0] === '$' && word.indexOf('/', 1) === -1 && word.indexOf('$', 1) === -1) {
      const dm = word.match(DOLLAR_CMD_RE);
      if (dm) {
        cmdPart = dm[1];
        tailPart = dm[2] || '';
      }
    }

    if (cmdPart) {
      out += `<span class="cmd-token">${escapeHtml(cmdPart)}</span>${tailPart ? escapeHtml(tailPart) : ''}`;
    } else {
      out += escapeHtml(word);
    }
    lastIdx = end;
  }
  if (lastIdx < str.length) {
    out += escapeHtml(str.slice(lastIdx));
  }
  return out;
}

let lastPromptHighlightHtml = '';

function syncPromptHighlightLayout() {
  if (!els.promptHighlight || !els.promptInput) return;
  els.promptHighlight.style.width = `${els.promptInput.clientWidth}px`;
  els.promptHighlight.style.height = `${els.promptInput.clientHeight}px`;
  els.promptHighlight.scrollTop = els.promptInput.scrollTop;
  els.promptHighlight.scrollLeft = els.promptInput.scrollLeft;
}

function syncPromptHighlight() {
  if (!els.promptHighlight || !els.promptInput) return;
  const val = els.promptInput.value || '';
  const focused = document.activeElement === els.promptInput;
  const activeSlash = focused ? detectSlashToken() : null;
  let html = renderCommandHighlightedHtml(val, {
    activeTokenRange: activeSlash ? { start: activeSlash.start, end: activeSlash.end } : null,
    allowDollar: state.activeProvider === 'codex',
  });
  if (val.endsWith('\n')) {
    html += '\u200b';
  }
  if (html !== lastPromptHighlightHtml) {
    lastPromptHighlightHtml = html;
    els.promptHighlight.innerHTML = html;
  }
  syncPromptHighlightLayout();
}

function resizePromptInput() {
  els.promptInput.style.height = 'auto';
  // Height cap/min are the textarea's own box; the 10px top inset now lives on
  // .composer-editor-wrap, so subtract it to preserve the previous outer footprint.
  els.promptInput.style.height = Math.min(130, Math.max(50, els.promptInput.scrollHeight)) + 'px';
  syncPromptHighlight();
}

// ---------------------------------------------------------------------------
// Prompt history (ArrowUp / ArrowDown), aligned with Antigravity's composer.
// ---------------------------------------------------------------------------

function resetPromptHistoryNav() {
  state.promptHistoryIdx = -1;
  state.promptHistoryDraft = '';
  state.promptHistorySnapshot = [];
}

function promptFromRun(run) {
  if (!run) return '';
  const prompt = runCache.get(run.id)?.prompt ?? run.prompt;
  return typeof prompt === 'string' ? prompt : '';
}

function getComposerPromptHistory() {
  const thread = getActiveThread();
  if (!thread?.runs?.length) return [];

  // Early turns of the thread may only have summaries so far; hydrate them once
  // so their full prompt text is available for the current history snapshot.
  hydrateThreadRuns(thread);

  const runs = thread.runs.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const history = [];
  for (const run of runs) {
    const prompt = promptFromRun(run);
    const key = prompt.trim();
    if (!key) continue;
    // Only collapse adjacent duplicates; keep the real chronological sequence.
    if (history[history.length - 1]?.trim() === key) continue;
    history.push(prompt);
  }
  return history;
}

let promptMeasureEl = null;

function canMeasurePromptVisualLines() {
  return typeof window !== 'undefined' && typeof window.getComputedStyle === 'function';
}

function getPromptMeasureEl(input) {
  if (!promptMeasureEl) {
    promptMeasureEl = document.createElement('div');
    promptMeasureEl.setAttribute('aria-hidden', 'true');
    const style = promptMeasureEl.style;
    style.position = 'absolute';
    style.top = '0';
    style.left = '-9999px';
    style.visibility = 'hidden';
    style.pointerEvents = 'none';
    style.height = 'auto';
    style.overflow = 'hidden';
    style.whiteSpace = 'pre-wrap';
    style.wordBreak = 'break-word';
    style.overflowWrap = 'break-word';
    document.body.appendChild(promptMeasureEl);
  }
  const computed = window.getComputedStyle(input);
  const style = promptMeasureEl.style;
  style.font = computed.font || '';
  if (!style.font) {
    style.fontStyle = computed.fontStyle;
    style.fontVariant = computed.fontVariant;
    style.fontWeight = computed.fontWeight;
    style.fontSize = computed.fontSize;
    style.lineHeight = computed.lineHeight;
    style.fontFamily = computed.fontFamily;
  }
  style.lineHeight = computed.lineHeight;
  style.letterSpacing = computed.letterSpacing;
  style.padding = computed.padding;
  style.border = computed.border;
  style.boxSizing = computed.boxSizing;
  style.width = `${input.clientWidth}px`;
  style.height = 'auto';
  style.whiteSpace = 'pre-wrap';
  style.wordBreak = 'break-word';
  style.overflowWrap = 'break-word';
  if (!promptMeasureEl.isConnected) document.body.appendChild(promptMeasureEl);
  return promptMeasureEl;
}

function measurePromptTextHeight(input, text) {
  const measure = getPromptMeasureEl(input);
  measure.textContent = text || ' ';
  return measure.getBoundingClientRect().height;
}

function isCaretOnFirstVisualLine(input) {
  const val = input.value || '';
  const pos = input.selectionStart ?? 0;
  if (val.length === 0 || pos === 0) return true;
  if (val.slice(0, pos).includes('\n')) return false;
  if (!canMeasurePromptVisualLines() || !input.clientWidth) return true;
  const lineHeight = measurePromptTextHeight(input, 'x');
  const beforeHeight = measurePromptTextHeight(input, val.slice(0, pos));
  return beforeHeight <= lineHeight + 1;
}

function isCaretOnLastVisualLine(input) {
  const val = input.value || '';
  const pos = input.selectionStart ?? 0;
  if (val.length === 0 || pos === val.length) return true;
  if (val.slice(pos).includes('\n')) return false;
  if (!canMeasurePromptVisualLines() || !input.clientWidth) return true;
  const oneLineBox = measurePromptTextHeight(input, 'x');
  const twoLineBox = measurePromptTextHeight(input, 'x\nx');
  const pureLineH = Math.max(1, twoLineBox - oneLineBox);
  const fullHeight = measurePromptTextHeight(input, val);
  const beforeHeight = measurePromptTextHeight(input, val.slice(0, pos));
  return fullHeight - beforeHeight < pureLineH / 2;
}

function promptTextIsMultiline(input, text) {
  if (text.includes('\n')) return true;
  if (!canMeasurePromptVisualLines() || !input.clientWidth) return false;
  const lineHeight = measurePromptTextHeight(input, 'x');
  return measurePromptTextHeight(input, text) > lineHeight + 1;
}

function applyPromptHistoryText(text, { caretAtStart = false } = {}) {
  const value = typeof text === 'string' ? text : '';
  els.promptInput.value = value;
  const caret = caretAtStart ? 0 : value.length;
  els.promptInput.setSelectionRange(caret, caret);
  resizePromptInput();
  syncSendBtnState();
  els.promptInput.scrollTop = caretAtStart ? 0 : els.promptInput.scrollHeight;
  syncPromptHighlightLayout();
}

async function submitPrompt() {
  if (state.uploadingCount > 0) {
    showToast('文件正在上传中，请稍候...');
    return;
  }
  const text = els.promptInput.value.trim();
  if (!text && state.attachments.length === 0) return;
  // Keep the draft (text + attachments) intact when the local CLI is missing; the
  // user can install it, hit "重新检测", and send without retyping anything.
  const activeCli = cliStatusFor();
  if (activeCli && !activeCli.installed) {
    showToast(`请先安装 ${providerLabel()} CLI，并点击「重新检测」后再发送`);
    return;
  }
  resetPromptHistoryNav();

  const thread = getActiveThread();
  const run = thread?.latestRun || (!state.isNewDraft ? state.activeRun : null);
  const resumeSessionId =
    run && run.sessionId && run.status !== 'running' && els.chkResume.checked ? run.sessionId : undefined;

  const prevText = els.promptInput.value;
  const prevAttachments = state.attachments.slice();
  const outgoingAttachments = prevAttachments.map(({ previewUrl, ...rest }) => rest);

  closePopovers();
  els.promptInput.value = '';
  els.promptInput.style.height = '';
  syncPromptHighlight();
  state.attachments = [];
  renderAttachments();
  state.stickToBottom = true;
  // Don't clear the draft yet: until app_start_run resolves, polling may still return
  // the previous run and would flash / snap the view back to it.
  const epoch = state.viewEpoch;

  try {
    if (state.config.followConversationCwd !== false) {
      await refreshHostWorkspace({ timeoutMs: 800 });
    }
    const payload = await callServer('app_start_run', {
      provider: state.activeProvider,
      prompt: text,
      cwd: getExplicitCwdArg(),
      resumeSessionId,
      attachments: outgoingAttachments,
    });
    // The user may have hit "+ 新对话" or picked another conversation while we waited;
    // applyPayload then merges background data only and leaves the view alone.
    if (state.viewEpoch === epoch) {
      state.isNewDraft = false;
      if (payload?.activeRun?.id) {
        state.selectedRunId = payload.activeRun.id;
      }
    }
    applyPayload(payload, { expectedEpoch: epoch });
    schedulePoll(400);
  } catch (err) {
    els.promptInput.value = prevText;
    resizePromptInput();
    state.attachments = prevAttachments;
    renderAttachments();
    showToast('发送失败: ' + (err?.message || err));
  }
}

let disposed = false;
let pendingUrgentPoll = false;

function requestImmediatePoll() {
  if (disposed) return;
  if (state.pollInFlight) {
    pendingUrgentPoll = true;
    return;
  }
  schedulePoll(0);
}

async function pollOnce() {
  if (disposed || state.pollInFlight) return;
  state.pollInFlight = true;
  const epoch = state.viewEpoch;
  try {
    const payload = await callServer('app_get_state', {
      selectedRunId: state.isNewDraft ? undefined : state.selectedRunId || undefined,
      knownRevision: state.revision,
      knownCwd: getEffectiveCwd(),
      knownCwdSource: state.config.cwdSource || '',
      knownProvider: state.activeProvider,
    });
    if (disposed) return;
    applyPayload(payload, { autoFocusLatest: true, expectedEpoch: epoch });
  } catch {
    // ignore transient poll error
  } finally {
    state.pollInFlight = false;
    if (!disposed) {
      if (pendingUrgentPoll) {
        pendingUrgentPoll = false;
        schedulePoll(0);
      } else {
        const anyRunning = state.runs.some((r) => r.status === 'running') || state.activeRun?.status === 'running';
        schedulePoll(anyRunning ? 650 : 2200);
      }
    }
  }
}

function schedulePoll(ms) {
  clearTimeout(state.pollTimer);
  if (disposed) return;
  state.pollTimer = setTimeout(pollOnce, ms);
}

// UI event bindings
els.engineBadge?.addEventListener('click', (e) => {
  e.stopPropagation();
  switchProvider(state.activeProvider === 'claude' ? 'codex' : 'claude');
});

els.btnEngineClaude.addEventListener('click', (e) => {
  e.stopPropagation();
  switchProvider('claude');
});

els.btnEngineCodex.addEventListener('click', (e) => {
  e.stopPropagation();
  switchProvider('codex');
});

els.btnCheckCli?.addEventListener('click', (e) => {
  e.stopPropagation();
  checkCliStatus();
});

els.btnRecheckCli?.addEventListener('click', (e) => {
  e.stopPropagation();
  checkCliStatus();
});

els.btnCopyCliCmd?.addEventListener('click', async (e) => {
  e.stopPropagation();
  const command = cliStatusFor()?.installCommand || '';
  const ok = await copyTextToClipboard(command);
  showToast(ok ? '安装命令已复制' : '复制失败，请手动选择命令复制');
});

els.btnSwitchOtherEngine?.addEventListener('click', (e) => {
  e.stopPropagation();
  const target =
    els.btnSwitchOtherEngine.dataset.target ||
    (state.activeProvider === 'claude' ? 'codex' : 'claude');
  switchProvider(target);
});

els.btnHistory.addEventListener('click', (e) => {
  e.stopPropagation();
  closePopovers();
  state.settingsOpen = false;
  renderSettingsDrawer();
  state.historyOpen = !state.historyOpen;
  renderHistoryDrawer();
});

els.btnSettings.addEventListener('click', (e) => {
  e.stopPropagation();
  closePopovers();
  state.historyOpen = false;
  renderHistoryDrawer();
  state.settingsOpen = !state.settingsOpen;
  if (state.settingsOpen) {
    state.settingsView = 'main';
  }
  renderSettingsDrawer();
  if (state.settingsOpen) {
    resetSettingsMainScroll();
    els.cwdInput.value = getEffectiveCwd();
    syncHostWorkspaceAndPoll();
    loadPluginStatus().then(() => {
      if (
        state.settingsOpen &&
        isNotifyUpdatesEnabled() &&
        Date.now() - state.lastAutoUpdateCheckAt > AUTO_UPDATE_CHECK_TTL_MS
      ) {
        checkPluginUpdate({ silent: true });
      }
    });
  }
});

els.btnOpenArchived?.addEventListener('click', (e) => {
  e.stopPropagation();
  state.settingsView = 'archive';
  renderSettingsDrawer();
});

els.btnOpenTrash?.addEventListener('click', (e) => {
  e.stopPropagation();
  state.settingsView = 'trash';
  renderSettingsDrawer();
});

els.btnBackSettings?.addEventListener('click', (e) => {
  e.stopPropagation();
  state.settingsView = 'main';
  renderSettingsDrawer();
  resetSettingsMainScroll();
});

els.btnBackSettingsTrash?.addEventListener('click', (e) => {
  e.stopPropagation();
  state.settingsView = 'main';
  state.emptyTrashConfirmUntil = 0;
  clearTimeout(state.emptyTrashConfirmTimer);
  state.emptyTrashConfirmTimer = null;
  renderSettingsDrawer();
  resetSettingsMainScroll();
});

els.btnEmptyTrash?.addEventListener('click', async (e) => {
  e.stopPropagation();
  await emptyTrash();
});

els.btnRestoreActive?.addEventListener('click', async (e) => {
  e.stopPropagation();
  const thread = getActiveThread();
  if (thread) await trashThread(thread, false);
});

els.btnPurgeActive?.addEventListener('click', async (e) => {
  e.stopPropagation();
  const thread = getActiveThread();
  if (thread) await deleteThread(thread, { fromTrash: true });
});

els.btnUnarchiveActive?.addEventListener('click', async (e) => {
  e.stopPropagation();
  const thread = getActiveThread();
  if (thread) await archiveThread(thread, false);
});

els.chkFollowCwd.addEventListener('change', async (e) => {
  e.stopPropagation();
  const follow = Boolean(els.chkFollowCwd.checked);
  try {
    await updateConfig({ followConversationCwd: follow });
    renderCwdSettings();
    showToast(follow ? '已开启自动跟随当前对话目录' : '已关闭自动跟随，使用固定工作目录');
  } catch (err) {
    els.chkFollowCwd.checked = !follow;
    showToast('更新设置失败: ' + (err?.message || err));
  }
});

async function saveCwdSetting({ closeAfter = false } = {}) {
  const val = els.cwdInput.value.trim();
  if (!val || val === getEffectiveCwd()) {
    if (closeAfter) {
      state.settingsOpen = false;
      renderSettingsDrawer();
    }
    return;
  }
  await updateConfig({ defaultCwd: val, followConversationCwd: false });
  renderCwdSettings();
  showToast('已固定工作目录（可随时重新勾选自动跟随）');
  if (closeAfter) {
    state.settingsOpen = false;
    renderSettingsDrawer();
  }
}

async function saveWaitTimeoutSetting({ blurAfter = false } = {}) {
  const saved = state.config.waitTimeoutSec ?? 45;
  const raw = els.waitTimeoutInput.value.trim();
  if (raw === '') {
    // Empty input: restore the saved value and do nothing (never treat '' as 0).
    els.waitTimeoutInput.value = String(saved);
    if (blurAfter) els.waitTimeoutInput.blur();
    return;
  }
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) {
    // Non-numeric input: restore the saved value and do nothing.
    els.waitTimeoutInput.value = String(saved);
    if (blurAfter) els.waitTimeoutInput.blur();
    return;
  }
  const clamped = Math.min(120, Math.max(5, n));
  const changed = clamped !== saved;
  // Backfill the normalized value in the input either way.
  els.waitTimeoutInput.value = String(clamped);
  if (!changed || state.waitTimeoutSavePending) {
    if (blurAfter) els.waitTimeoutInput.blur();
    return;
  }
  state.waitTimeoutSavePending = true;
  if (blurAfter) els.waitTimeoutInput.blur();
  try {
    await updateConfig({ waitTimeoutSec: clamped });
    renderWaitTimeout();
    showToast(
      n !== clamped
        ? `已设置任务读取间隔为 ${clamped} 秒（输入超出范围，已自动调整）`
        : `已设置任务读取间隔为 ${clamped} 秒`
    );
  } catch (err) {
    els.waitTimeoutInput.value = String(saved);
    showToast('更新设置失败: ' + (err?.message || err));
  } finally {
    state.waitTimeoutSavePending = false;
  }
}

async function pickDirectory() {
  if (state.pickingCwd) return;
  state.pickingCwd = true;
  renderCwdSettings();
  try {
    const res = await callServer(
      'app_pick_directory',
      { initialDir: getEffectiveCwd() },
      { timeout: 300000 }
    );
    if (!res || res.canceled) return;
    applyConfigResponse(res);
    els.cwdInput.value = getEffectiveCwd();
    showToast('已切换工作目录');
  } catch (err) {
    showToast('选择文件夹失败: ' + (err?.message || err));
  } finally {
    state.pickingCwd = false;
    renderCwdSettings();
  }
}

els.btnPickCwd.addEventListener('mousedown', (e) => {
  // Prevent cwdInput blur from firing save before picker opens
  e.preventDefault();
});

els.btnPickCwd.addEventListener('click', (e) => {
  e.stopPropagation();
  pickDirectory();
});

els.cwdInput.addEventListener('dblclick', (e) => {
  e.stopPropagation();
  pickDirectory();
});

els.cwdInput.addEventListener('blur', () => {
  if (state.pickingCwd) return;
  saveCwdSetting({ closeAfter: false }).catch(() => {});
});

els.waitTimeoutInput.addEventListener('click', (e) => {
  // Keep the settings drawer open while interacting with the input.
  e.stopPropagation();
});

els.waitTimeoutInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    // Save and blur in one step; the blur handler sees the already-saved value
    // and skips re-submitting, so Enter + blur never double-fire.
    saveWaitTimeoutSetting({ blurAfter: true }).catch(() => {});
  } else if (e.key === 'Escape') {
    state.settingsOpen = false;
    renderSettingsDrawer();
  }
});

els.waitTimeoutInput.addEventListener('blur', () => {
  saveWaitTimeoutSetting({ blurAfter: false }).catch(() => {});
});

els.waitTimeoutInput.addEventListener('change', () => {
  saveWaitTimeoutSetting({ blurAfter: false }).catch(() => {});
});

els.btnNew.addEventListener('click', () => {
  closePopovers();
  resetPromptHistoryNav();
  // Invalidate every request already in flight so they can't pull us back.
  state.viewEpoch += 1;
  state.historyOpen = false;
  state.settingsOpen = false;
  state.isNewDraft = true;
  state.activeRun = null;
  state.selectedRunId = null;
  state.subagentView = null;
  renderAll();
  syncHostWorkspaceAndPoll();
  els.promptInput.focus();
});

els.btnModelPicker.addEventListener('click', (e) => {
  e.stopPropagation();
  state.historyOpen = false;
  state.settingsOpen = false;
  renderHistoryDrawer();
  renderSettingsDrawer();
  togglePopover('model');
});

els.btnModePicker.addEventListener('click', (e) => {
  e.stopPropagation();
  state.historyOpen = false;
  state.settingsOpen = false;
  renderHistoryDrawer();
  renderSettingsDrawer();
  togglePopover('mode');
});

els.btnContextUsage?.addEventListener('click', (e) => {
  e.stopPropagation();
  state.historyOpen = false;
  state.settingsOpen = false;
  renderHistoryDrawer();
  renderSettingsDrawer();
  togglePopover('usage');
});

els.cuCompactBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  fillCompactPrompt();
});

els.btnReloadModels.addEventListener('click', async (e) => {
  e.stopPropagation();
  const payload = await callServer('app_reload_models', { provider: state.activeProvider });
  applyConfigResponse(payload);
  showToast(`已重新读取 ${providerDef().label} 模型列表`);
});

els.chkUltracode?.addEventListener('change', async (e) => {
  e.stopPropagation();
  const enabled = Boolean(els.chkUltracode.checked);
  state.config.ultracode = enabled;
  renderUltracodeState();
  try {
    await updateConfig({ ultracode: enabled });
    showToast(enabled ? 'Ultracode: 已开启（多 Agent 工作流编排）' : 'Ultracode: 已关闭');
  } catch (err) {
    state.config.ultracode = !enabled;
    renderUltracodeState();
    showToast('切换 Ultracode 失败: ' + (err?.message || err));
  }
});

els.chkCodexPersistent?.addEventListener('change', async (e) => {
  e.stopPropagation();
  const enabled = Boolean(els.chkCodexPersistent.checked);
  const info = currentModelInfo();
  if (enabled && !modelSupportsPersistent(info)) {
    els.chkCodexPersistent.checked = false;
    showToast('当前模型不支持 Persistent');
    return;
  }
  const prevEffort = state.config.effort;
  if (enabled) {
    if (prevEffort && prevEffort !== 'persistent') {
      state.lastCodexSliderEffort = prevEffort;
    }
    state.config.effort = 'persistent';
    effortSlider.setOverride({ id: 'persistent', label: effortLabel('persistent', 'codex') });
    renderUltracodeState();
    try {
      await updateConfig({ effort: 'persistent' });
      showToast('Persistent: 已开启（持续深度推进长耗时任务）');
    } catch (err) {
      state.config.effort = prevEffort;
      effortSlider.setOverride(null);
      effortSlider.update({ effortId: prevEffort });
      renderUltracodeState();
      showToast('切换 Persistent 失败: ' + (err?.message || err));
    }
    return;
  }

  const nextEffort = resolveCodexSliderFallback(info);
  state.config.effort = nextEffort;
  state.lastCodexSliderEffort = nextEffort;
  effortSlider.setOverride(null);
  effortSlider.update({ effortId: nextEffort });
  renderUltracodeState();
  try {
    await updateConfig({ effort: nextEffort });
    showToast(`Persistent: 已关闭 · 推理强度: ${effortLabel(nextEffort, 'codex')}`);
  } catch (err) {
    state.config.effort = prevEffort;
    if (prevEffort === 'persistent') {
      effortSlider.setOverride({ id: 'persistent', label: effortLabel('persistent', 'codex') });
    }
    renderUltracodeState();
    showToast('切换 Persistent 失败: ' + (err?.message || err));
  }
});

els.chkCodexFastMode?.addEventListener('change', async (e) => {
  e.stopPropagation();
  const enabled = Boolean(els.chkCodexFastMode.checked);
  const info = currentModelInfo();
  if (enabled && !modelSupportsFastMode(info)) {
    els.chkCodexFastMode.checked = false;
    showToast('当前模型不支持快速模式');
    return;
  }
  state.config.fastMode = enabled;
  renderUltracodeState();
  try {
    await updateConfig({ fastMode: enabled });
    showToast(enabled ? '快速模式 (1.5x): 已开启' : '快速模式 (1.5x): 已关闭');
  } catch (err) {
    state.config.fastMode = !enabled;
    renderUltracodeState();
    showToast('切换快速模式失败: ' + (err?.message || err));
  }
});

els.btnExtra.addEventListener('click', (e) => {
  e.stopPropagation();
  state.historyOpen = false;
  state.settingsOpen = false;
  renderHistoryDrawer();
  renderSettingsDrawer();
  togglePopover('extra');
});

els.btnUploadFile.addEventListener('click', (e) => {
  e.stopPropagation();
  closePopovers();
  els.fileUploadInput.value = '';
  els.fileUploadInput.click();
});

els.fileUploadInput.addEventListener('change', () => {
  if (els.fileUploadInput.files?.length) {
    uploadBrowserFiles(els.fileUploadInput.files);
  }
  els.fileUploadInput.value = '';
});

els.btnAddContext.addEventListener('click', (e) => {
  e.stopPropagation();
  openContextPicker('', null);
});

els.btnReloadContext.addEventListener('click', (e) => {
  e.stopPropagation();
  loadContextFiles(els.contextSearchInput.value, true);
});

els.contextSearchInput.addEventListener('input', () => {
  const q = els.contextSearchInput.value;
  clearTimeout(state.contextSearchTimer);
  state.contextSearchTimer = setTimeout(() => {
    loadContextFiles(q, false);
  }, 110);
});

els.contextSearchInput.addEventListener('keydown', (e) => {
  const len = state.contextFiles.length;
  if (e.key === 'ArrowDown' && len > 0) {
    e.preventDefault();
    state.contextActiveIdx = (state.contextActiveIdx + 1) % len;
    highlightListActive(els.contextList, state.contextActiveIdx);
  } else if (e.key === 'ArrowUp' && len > 0) {
    e.preventDefault();
    state.contextActiveIdx = (state.contextActiveIdx - 1 + len) % len;
    highlightListActive(els.contextList, state.contextActiveIdx);
  } else if (e.key === 'Enter' && len > 0) {
    e.preventDefault();
    const item = state.contextFiles[state.contextActiveIdx];
    if (item) toggleContextAttachment(item);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closePopovers();
    els.promptInput.focus();
  }
});

els.btnSlash.addEventListener('click', (e) => {
  e.stopPropagation();
  state.historyOpen = false;
  state.settingsOpen = false;
  renderHistoryDrawer();
  renderSettingsDrawer();
  if (state.openPopover === 'slash') {
    closePopovers();
    return;
  }
  state.slashQuery = '';
  state.slashRange = null;
  state.slashTriggeredByTyping = false;
  state.slashActiveIdx = 0;
  state.slashPrefix = '/';
  togglePopover('slash');
  renderSlashList();
  refreshSkills(false);
});

els.btnReloadSkills.addEventListener('click', (e) => {
  e.stopPropagation();
  refreshSkills(true);
});

els.cwdInput.addEventListener('keydown', async (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    await saveCwdSetting({ closeAfter: true });
  } else if (e.key === 'Escape') {
    state.settingsOpen = false;
    renderSettingsDrawer();
  }
});

els.promptInput.addEventListener('input', () => {
  // Any manual edit leaves history browsing and makes the current text a draft.
  resetPromptHistoryNav();
  resizePromptInput();
  syncSendBtnState();
  syncInlineTriggers();
});

els.promptInput.addEventListener('scroll', syncPromptHighlightLayout);
els.promptInput.addEventListener('keyup', syncPromptHighlight);
els.promptInput.addEventListener('click', () => {
  syncPromptHighlight();
  // Only re-sync when an inline autocomplete is already active; a plain click
  // must never pop a panel open on its own.
  if (state.slashTriggeredByTyping || state.mentionRange) {
    syncInlineTriggers();
  }
});
els.promptInput.addEventListener('blur', syncPromptHighlight);
els.promptInput.addEventListener('compositionupdate', syncPromptHighlight);
els.promptInput.addEventListener('compositionend', syncPromptHighlight);

const promptResizeObserver =
  typeof ResizeObserver !== 'undefined' && els.promptInput
    ? new ResizeObserver(() => syncPromptHighlightLayout())
    : null;
if (promptResizeObserver && els.promptInput) {
  promptResizeObserver.observe(els.promptInput);
}

const timelineResizeObserver =
  typeof ResizeObserver !== 'undefined' && els.timeline
    ? new ResizeObserver(() => updateScrollToBottomBtn())
    : null;
if (timelineResizeObserver && els.timeline) {
  timelineResizeObserver.observe(els.timeline);
} else {
  window.addEventListener('resize', updateScrollToBottomBtn);
}

els.promptInput.addEventListener('paste', (e) => {
  resetPromptHistoryNav();
  const files = e.clipboardData?.files;
  if (files && files.length > 0) {
    e.preventDefault();
    uploadBrowserFiles(files);
  }
});

els.composerBox.addEventListener('dragover', (e) => {
  e.preventDefault();
  els.composerBox.classList.add('drag-over');
});

els.composerBox.addEventListener('dragleave', (e) => {
  if (!els.composerBox.contains(e.relatedTarget)) {
    els.composerBox.classList.remove('drag-over');
  }
});

els.composerBox.addEventListener('drop', (e) => {
  e.preventDefault();
  els.composerBox.classList.remove('drag-over');
  if (e.dataTransfer?.files?.length) {
    uploadBrowserFiles(e.dataTransfer.files);
  }
});

els.promptInput.addEventListener('keydown', (e) => {
  if (state.openPopover === 'slash') {
    const items = getFilteredSkills();
    if (e.key === 'ArrowDown' && items.length > 0) {
      e.preventDefault();
      state.slashActiveIdx = (state.slashActiveIdx + 1) % items.length;
      highlightListActive(els.slashList, state.slashActiveIdx);
      return;
    }
    if (e.key === 'ArrowUp' && items.length > 0) {
      e.preventDefault();
      state.slashActiveIdx = (state.slashActiveIdx - 1 + items.length) % items.length;
      highlightListActive(els.slashList, state.slashActiveIdx);
      return;
    }
    if ((e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) && items.length > 0) {
      e.preventDefault();
      selectSkill(items[state.slashActiveIdx] || items[0]);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      closePopovers();
      return;
    }
  }

  if (state.openPopover === 'context' && state.mentionRange) {
    const len = state.contextFiles.length;
    if (e.key === 'ArrowDown' && len > 0) {
      e.preventDefault();
      state.contextActiveIdx = (state.contextActiveIdx + 1) % len;
      highlightListActive(els.contextList, state.contextActiveIdx);
      return;
    }
    if (e.key === 'ArrowUp' && len > 0) {
      e.preventDefault();
      state.contextActiveIdx = (state.contextActiveIdx - 1 + len) % len;
      highlightListActive(els.contextList, state.contextActiveIdx);
      return;
    }
    if ((e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) && len > 0) {
      e.preventDefault();
      const item = state.contextFiles[state.contextActiveIdx] || state.contextFiles[0];
      if (item) toggleContextAttachment(item);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      closePopovers();
      return;
    }
  }

  const promptEl = els.promptInput;
  if (
    (e.key === 'ArrowUp' || e.key === 'ArrowDown') &&
    !e.isComposing &&
    e.keyCode !== 229 &&
    !e.altKey &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.shiftKey &&
    promptEl.selectionStart === promptEl.selectionEnd &&
    state.openPopover !== 'slash' &&
    !(state.openPopover === 'context' && state.mentionRange)
  ) {
    if (e.key === 'ArrowUp' && isCaretOnFirstVisualLine(promptEl)) {
      if (state.promptHistoryIdx === -1) {
        const history = getComposerPromptHistory();
        if (history.length === 0) return;
        state.promptHistoryDraft = promptEl.value;
        state.promptHistorySnapshot = history;
        state.promptHistoryIdx = 0;
      } else if (state.promptHistoryIdx + 1 < state.promptHistorySnapshot.length) {
        state.promptHistoryIdx += 1;
      } else {
        // Already at the oldest entry: stay on it and keep the caret at line start.
        e.preventDefault();
        return;
      }
      e.preventDefault();
      const text = state.promptHistorySnapshot[state.promptHistoryIdx] || '';
      applyPromptHistoryText(text, { caretAtStart: promptTextIsMultiline(promptEl, text) });
      return;
    }

    if (e.key === 'ArrowDown' && state.promptHistoryIdx >= 0 && isCaretOnLastVisualLine(promptEl)) {
      e.preventDefault();
      if (state.promptHistoryIdx > 0) {
        state.promptHistoryIdx -= 1;
        applyPromptHistoryText(state.promptHistorySnapshot[state.promptHistoryIdx] || '', {
          caretAtStart: false,
        });
      } else {
        const draft = state.promptHistoryDraft;
        resetPromptHistoryNav();
        applyPromptHistoryText(draft, { caretAtStart: false });
      }
      return;
    }
  }

  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    if (state.activeRun?.status === 'running' && !state.isNewDraft) return;
    submitPrompt();
  }
});

const uiAbort = new AbortController();

document.addEventListener(
  'keydown',
  (e) => {
    if (e.key === 'Escape' && pendingUltraConfirm) {
      e.preventDefault();
      closeUltraFullAccessModal({ revert: true });
      return;
    }
    if (e.key === 'Escape' && state.openPopover === 'usage') {
      e.preventDefault();
      closePopovers();
    }
  },
  { signal: uiAbort.signal }
);

function closeAllOverlays() {
  if (pendingUltraConfirm) {
    closeUltraFullAccessModal({ revert: true });
  }
  if (state.openPopover) {
    closePopovers();
  }
  if (state.historyOpen) {
    state.historyOpen = false;
    renderHistoryDrawer();
  }
  if (state.settingsOpen && !state.pickingCwd) {
    state.settingsOpen = false;
    renderSettingsDrawer();
  }
}

document.addEventListener(
  'click',
  (e) => {
    if (Date.now() < suppressOutsideClickUntil) return;
    if (e.target === els.promptInput) {
      // Clicking back into the composer keeps a panel open only while the caret
      // is still inside the token that opened it; every other case closes.
      const keepSlash =
        state.openPopover === 'slash' &&
        state.slashTriggeredByTyping &&
        Boolean(detectSlashToken());
      const keepContext =
        state.openPopover === 'context' &&
        Boolean(state.mentionRange) &&
        Boolean(detectAtToken());
      if (!keepSlash && !keepContext) {
        closePopovers();
      }
    } else if (
      !e.target.closest('.popover') &&
      !e.target.closest('.picker-trigger') &&
      !e.target.closest('.mode-trigger') &&
      !e.target.closest('.context-usage-trigger') &&
      !e.target.closest('.toolbar-icon-btn')
    ) {
      closePopovers();
    }
    if (state.historyOpen && !e.target.closest('.history-drawer') && !e.target.closest('#btnHistory')) {
      state.historyOpen = false;
      renderHistoryDrawer();
    }
    if (state.settingsOpen && !e.target.closest('.settings-drawer') && !e.target.closest('#btnSettings')) {
      state.settingsOpen = false;
      renderSettingsDrawer();
    }
  },
  { signal: uiAbort.signal }
);

// When user clicks back into Antigravity (outside this iframe), window loses focus:
// automatically close any open popovers and drawers.
window.addEventListener(
  'blur',
  () => {
    if (Date.now() < suppressOutsideClickUntil) return;
    closeAllOverlays();
  },
  { signal: uiAbort.signal }
);

document.addEventListener(
  'visibilitychange',
  () => {
    if (document.hidden) closeAllOverlays();
  },
  { signal: uiAbort.signal }
);

// ---------------------------------------------------------------------------
// Connect & Bootstrap
// ---------------------------------------------------------------------------

let bootLoopsStarted = false;
let cleanupInstalled = false;
let bootWatchdogTimer = null;

// A silently hanging connect/fetch would otherwise spin forever: surface the
// retry affordance after 20s. A later successful load still fades the overlay out.
function armBootWatchdog() {
  clearTimeout(bootWatchdogTimer);
  bootWatchdogTimer = setTimeout(() => {
    if (disposed || hasInitialPayload) return;
    showBootError('连接超时，请点击重新连接');
  }, 20000);
}

function disarmBootWatchdog() {
  clearTimeout(bootWatchdogTimer);
  bootWatchdogTimer = null;
}

function installCleanup() {
  // Always take ownership of the global: a hot swap has already invoked the
  // previous build's cleanup, so keep our own module-scoped guard instead of
  // trusting whatever closure is still hanging off window.
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  window.__AGY_CLAUDE_CODEX_CLEANUP__ = () => {
    disposed = true;
    uiAbort.abort();
    promptResizeObserver?.disconnect();
    timelineResizeObserver?.disconnect();
    promptMeasureEl?.remove();
    promptMeasureEl = null;
    effortSlider?.destroy?.();
    clearTimeout(state.pollTimer);
    clearTimeout(state.contextSearchTimer);
    clearTimeout(bootHideTimer);
    disarmBootWatchdog();
    clearInterval(liveClockTimer);
  };
}

// Polling, the live clock and the cleanup hook start only once. A retry after a
// failed boot reuses this instead of stacking duplicate timers.
function startBootLoops() {
  installCleanup();
  if (bootLoopsStarted || disposed) return;
  bootLoopsStarted = true;
  renderEngineChrome();
  schedulePoll(1000);
  liveClockTimer = setInterval(updateLiveClock, 1000);
  loadPluginStatus().then(() => {
    if (
      !disposed &&
      isNotifyUpdatesEnabled() &&
      Date.now() - state.lastAutoUpdateCheckAt > AUTO_UPDATE_CHECK_TTL_MS
    ) {
      checkPluginUpdate({ silent: true });
    }
  });
}

// Apply the first full state snapshot, then focus the active engine's own latest
// run (or its empty state) — never another engine's run. A second app_get_state is
// only sent when the focused run has no complete events payload yet.
async function applyInitialState(initial) {
  applyPayload(initial, { autoFocusLatest: true });

  const provider = state.activeProvider;
  const targetRunId = initial?.latestRunIds?.[provider] || null;
  if (!targetRunId) {
    state.isNewDraft = true;
    state.activeRun = null;
    state.selectedRunId = null;
    renderAll();
    return;
  }

  const hasFullRun = state.activeRun?.id === targetRunId && Array.isArray(state.activeRun.events);
  if (!hasFullRun) {
    const focused = await callServer('app_get_state', { selectedRunId: targetRunId });
    if (disposed) return;
    applyPayload(focused);
  }
}

async function boot() {
  let initFailed = false;
  armBootWatchdog();

  try {
    installHostSync();
    await refreshHostWorkspace({ timeoutMs: 300 });
    effortSlider?.refreshColors?.();
    renderUltracodeState();

    setBootLoadingText('正在加载会话与配置...');
    const initial = await callServer('app_get_state', {});
    if (disposed) return;
    hasInitialPayload = true;
    await applyInitialState(initial);
  } catch (err) {
    disarmBootWatchdog();
    if (disposed) return;
    els.liveStatusText.textContent = '初始化失败';
    if (!hasInitialPayload) {
      // Nothing rendered yet: keep the overlay up and offer a retry instead of
      // leaving the user staring at an endless spinner.
      initFailed = true;
      installCleanup();
      showBootError(err?.message || '连接本机 Sidecar 失败');
    } else {
      showToast(err?.message || '连接本机 Sidecar 失败');
    }
  }

  disarmBootWatchdog();
  if (disposed) return;
  if (initFailed) return;

  // First render is done (or the panel already had data): reveal it immediately.
  hideBootLoading();
  startBootLoops();
}

// Retry guard: a failed boot leaves the overlay up with this button visible.
async function retryBoot() {
  if (els.btnBootRetry) els.btnBootRetry.style.display = 'none';
  els.bootLoading?.classList.remove('has-error');
  setBootLoadingText('正在重新连接...');
  await boot();
}

els.btnBootRetry?.addEventListener('click', () => {
  retryBoot().catch((err) => {
    showBootError(err?.message || '连接 MCP Server 失败');
    console.error(err);
  });
});

boot().catch((err) => {
  els.liveStatusText.textContent = '连接异常';
  if (!hasInitialPayload) showBootError(err?.message || '连接 MCP Server 失败');
  console.error(err);
});
