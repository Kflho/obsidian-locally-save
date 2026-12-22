import { BUNDLE_ROOT_DIR, BUNDLE_SUBDIR } from '../bundle/paths';
import { DEFAULT_EXCLUDES } from '../sync/exclude';
import { toNative } from '../utils/paths';

/**
 * 插件设置的**数据模型**：字段定义、默认值、取值收敛。
 *
 * 面板怎么渲染不在这里（见 `fields/` 与 `tab.ts`）；这里只回答
 * "有哪些设置、默认是多少、脏数据怎么收敛"。
 *
 * 0.8.0 删除「同步到本地副本」通道、0.11.0 把应用收成"严格同步"之后，设置只剩两件事：
 * **包放在哪 / 什么时候自动导出**。
 */

/** 日志级别：控制台里输出多少（见 log.ts） */
export const LOG_LEVELS = ['silent', 'error', 'debug'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** 日志级别的「取值 → 显示文案」，下拉控件与默认值校验共用 */
export const LOG_LEVEL_OPTIONS: Record<LogLevel, string> = {
	silent: '不输出',
	error: '只记错误',
	debug: '全部输出（排查时用）',
};

/** 自动导出间隔（分钟）：键是存进 data.json 的值，值是面板上的文案 */
export const SYNC_INTERVAL_OPTIONS: Record<string, string> = {
	'0': '不导出',
	'5': '每 5 分钟',
	'15': '每 15 分钟',
	'30': '每 30 分钟',
	'60': '每 1 小时',
	'180': '每 3 小时',
};

/**
 * 保存之后隔多久导出一份包：**0 ＝ 不导出**。
 *
 * 以前是"开关 + 间隔"两项，改成一个下拉：开关关掉时那个间隔项就藏在面板里，
 * 等于一个设置还得配一个依赖它的设置，用户看到的印象是"设置项过多"。
 */
export const SAVE_DELAY_OPTIONS: Record<string, string> = {
	'0': '不导出',
	'10': '保存 10 秒后导出',
	'30': '保存 30 秒后导出',
	'60': '保存 1 分钟后导出',
	'300': '保存 5 分钟后导出',
};

export const BUNDLE_MODE_OPTIONS: Record<string, string> = {
	full: '完整备份（整个仓库）',
	changes: '更新包（自上次导出后变过的文件）',
};

/**
 * 「多久拉一次 git 远程」的可选值（分钟；`0` ＝ 只手动）。
 *
 * 拉取只是 `git fetch`，没变化时几乎不花流量；但没必要每 30 秒都去问一次。
 * 推送不受这个限制 —— 本机留了新包，下一个 30 秒的节拍就会推。
 */
export const GIT_PULL_OPTIONS: Record<string, string> = {
	'0': '只手动',
	'1': '每 1 分钟',
	'5': '每 5 分钟',
	'15': '每 15 分钟',
	'30': '每 30 分钟',
	'60': '每 1 小时',
};

/**
 * **同步方向**（0.8.0 之前也有这一项，那会儿管的是"本地副本"；现在管 git 远程仓库）。
 *
 * 三种取值表示"这台机器负责的同步方向"（0.15 起是硬边界）：
 * - `both`：收发都做 —— 收到先弹窗确识别，应用后把本机改动导出回传；
 * - `upload`：只推 —— 只发不收，不应用对方的包；
 * - `download`：只拉 —— 只收不发，收到直接应用（本机改动进回收目录），**也不导出任何包**。
 */
export type SyncDirection = 'both' | 'upload' | 'download';

export const DIRECTION_OPTIONS: Record<SyncDirection, string> = {
	both: '双向：收发都做',
	upload: '仅推：只发不收',
	download: '仅拉：只收不发（收到直接应用）',
};

/**
 * 「更新包累积到多大就提醒立新基准」的可选值：**0 ＝ 不提醒**（键是存进 data.json 的 MB 数）。
 *
 * 更新包是"自起点那份完整备份累积"的，变大了就该导一份新的完整备份换基准 ——
 * 这是新模型里唯一需要用户做的维护动作（0.14 起；0.11 删过这一项，现在它又有前提了）。
 */
export const SIZE_WARN_OPTIONS: Record<string, string> = {
	'0': '不提醒',
	'10': '超过 10 MB 时提醒',
	'20': '超过 20 MB 时提醒',
	'50': '超过 50 MB 时提醒',
	'100': '超过 100 MB 时提醒',
	'200': '超过 200 MB 时提醒',
};

/** 同步包文件的后缀由格式模块定义，这里只用于界面提示 */
export const BUNDLE_EXTENSION = '.lsave';

export interface PluginSettings {
	// ------------------------------------------------------------ 通用
	/** 总开关：关掉后插件自己注册的入口不工作（设置面板本身仍然可用） */
	enabled: boolean;
	/** 控制台输出级别 */
	logLevel: LogLevel;
	/** 把同步失败异常写进插件目录 debug.log（JSONL，512KB 轮转）；默认开，排查完可关 */
	debugLog: boolean;

	// ------------------------------------------------------------ 包的内容
	/** 不纳入同步包的文件：一行一条（写法同 .gitignore，见 src/sync/exclude.ts） */
	excludePatterns: string;

	// 0.11.0 删掉了「应用同步包时的默认处理」那一组三项（`propagateDeletions` /
	// `deletedToTrash` / `conflictStrategy`）：应用只剩一种语义 ——
	// **严格同步**（应用完仓库 == 包），没有可配的地方。合并那种方式（`ApplyStrictness.normal`）
	// 只剩引擎与测试在用，它的默认值写在 `bundle/apply.ts` 里。

	// ------------------------------------------------------------ 自动导出
	// 这三个只管**时机**，留不留、留哪种看下面的 autoExport* 两个开关。
	// 两个开关都关着时，触发了也什么都不做（只记一条日志）—— 不弹错。
	/** Obsidian 启动后自动导出一份包 */
	syncOnStartup: boolean;
	/** 定时同步间隔（分钟），0 = 关；同时驱动定时导出和 git 推送和拉取（0.16 起合并为一个选项） */
	autoSyncInterval: number;
	/** 保存笔记后隔多久导出一份包（秒）；**0 ＝ 不导出** */
	syncAfterSaveDelay: number;

	// ------------------------------------------------------------ 同步包
	/** 同步包放哪儿（绝对路径）；**必填**：留空时导出与应用都不可用，只提示去填 */
	bundleDir: string;
	/** 应用前校验包的完整性（读一遍全包算校验和，大包会慢一点） */
	bundleVerify: boolean;
	/** 把 .lsave 拖到 Obsidian 窗口上时，自动打开"应用同步包"对话框 */
	dropBundleToApply: boolean;
	/**
	 * 发现"给我的新更新包"时自动应用 —— 但**只在完全不会动到本地已有东西时**。
	 *
	 * 完整备份永远不自动应用（它可能删掉本机独有的文件）；要删文件 / 覆盖本地改动 /
	 * 会产生冲突副本时，也只提示一句，让人自己打开看。理由是那条老规矩：
	 * 删除是唯一不可逆的动作，宁可留着。
	 */
	autoApplyIncoming: boolean;
	/**
	 * **双向时收到包也不弹确认**，直接按「仅拉」的镜像策略应用（显式 opt-in）。
	 *
	 * 给无人值守 / REST / MCP 用：否则 `both` 只会把确认窗留在那儿，命令返回了但状态没有变化。
	 * 会覆盖 / 删除本地文件（进回收目录），所以默认关；开之前用户明确知道这是"不确认"。
	 */
	autoApplyIncomingBoth: boolean;
	/** 导出时导一个更新包（只装自上一个基准以来的新改动；几乎不额外花时间） */
	autoExportChanges: boolean;
	/** 导出时导一份完整备份（每次都重写整个仓库，慢，默认关） */
	autoExportFull: boolean;
	/**
	 * 更新包**从哪个状态**开始：留空 ＝ **本机当前使用的这一份完整备份**（默认）；否则是**基准校验值**
	 * （16 位十六进制，见 `bundle/baseline.ts`）。
	 *
	 * 存校验值而不是版本号的原因：版本号说的是"内容走到第几版"，
	 * 两边的"第 32 版"完全可能是**两份不同的完整备份**。用户实测实际出现过：按"第 32 版"
	 * 选起点，对方回「基准不一致」—— 选中的那份根本不是对方手里那份。
	 * 校验值是内容的直接证据，也是对方「更新记录」顶部那行「基准：… · 校验值 xxxx」里的值。
	 *
	 * （0.14 起"留空"的含义从"自动接在这条线的最新点后面"变成"本机当前使用的这一份完整备份"：
	 * 点只有完整备份了，没有线头可接。日常完全一样 —— 只有在"我位于后面"时才会不同，
	 * 而那正是这次要删除的那种隐式行为。）
	 */
	changesFromState: string;
	/**
	 * 更新包**到哪个状态**为止：留空 ＝ 最新（当前仓库，现在这一刻）；否则是某一份完整备份的
	 * **基准校验值** —— 导一份"从起点到那一刻"的**差分更新包**（内容取自那份包的负载）。
	 */
	changesToState: string;
	/**
	 * **更新包累积到多大就提醒立新基准**（MB，`0` ＝ 不提醒）。
	 *
	 * 0.11 删过这一项（那会儿是链条模型：更新包只装一环，不存在"越攒越大"）；
	 * 0.14 更新包又回到"自起点那份完整备份累积"，这个提醒重新有了前提 ——
	 * **字段名沿用老的**，老 `data.json` 里存过的值正好接着生效。
	 */
	bundleSizeWarnLimit: number;

	// ------------------------------------------------------------ git 远程（0.15）
	/**
	 * **把同步包文件夹接到一个 git 仓库**（默认关）。
	 *
	 * 关着时插件一个网络请求都不发；打开后也只是"同步包文件夹"这一个 git 工作区在推送和拉取 ——
	 * **整库永远不提交到 Git**，库多大都不影响。
	 */
	gitEnabled: boolean;
	/** 远程地址：HTTPS 或 SSH。**只在"接入"动作里写进 `.git/config`**，不会自动改已有的 */
	gitRemote: string;
	/** 分支名（默认 `main`） */
	gitBranch: string;
	/**
	 * **方向**：`both` 互相应用、`upload` 只推、`download` 只拉。
	 *
	 * 字段名沿用 0.8.0 之前那一项（老 `data.json` 里的 `both/upload/download` 正好接着用）：
	 * 那时管的是"本地副本"，现在管 git 远程仓库 —— 语义还是"谁准"。
	 */
	syncDirection: SyncDirection;
	/** git 程序路径；留空 ＝ 从 PATH 里找 */
	gitPath: string;

	// ------------------------------------------------------------ 界面
	/** 左侧栏：立即导出（按两个「自动导出」开关留一次） */
	ribbonSyncIcon: boolean;
	/** 左侧栏：同步包窗口（应用与导出共用同一个图标） */
	ribbonBundleIcon: boolean;
	/** 在右下角状态栏显示状态（含上次导出的时间与结果、进行中的进度） */
	showStatusBar: boolean;
}

export const DEFAULT_SETTINGS: PluginSettings = {
	enabled: true,
	logLevel: 'error',
	debugLog: true,

	excludePatterns: DEFAULT_EXCLUDES,

	syncOnStartup: false,
	autoSyncInterval: 0,
	// 0 ＝ 不同步：会往磁盘写文件的事，默认都得用户自己点头
	syncAfterSaveDelay: 0,

	bundleDir: '',
	bundleVerify: true,
	dropBundleToApply: true,
	// 会往磁盘写文件的事，默认都得用户自己点头
	autoApplyIncoming: false,
	// 双向也不确认 = 无人值守；默认关，开了就是明确选择"不弹窗直接应用"
	autoApplyIncomingBoth: false,
	// 会往磁盘写文件的事，默认都得用户自己点头
	autoExportChanges: false,
	autoExportFull: false,
	// 留空 ＝ 从"本机当前使用的这一份完整备份"到"最新（当前仓库）"
	changesFromState: '',
	changesToState: '',
	// 更新包搬过 20 MB 就提醒"该立新完整备份了"；0 ＝ 不提醒
	bundleSizeWarnLimit: 20,

	// git 远程：默认关（关着时一个网络请求都不发）；同步包文件夹就是一个 git 工作区
	gitEnabled: false,
	gitRemote: '',
	gitBranch: 'main',
	syncDirection: 'both',
	gitPath: '',

	ribbonSyncIcon: true,
	ribbonBundleIcon: true,
	showStatusBar: true,
};

// ------------------------------------------------------------------ 取值收敛
// data.json 有两个来源：旧版本写入，或手工改坏。设置面板读 / 写与插件启动
// 读盘都走这几个函数，保证拿到的永远是合法值。

export function coerceBoolean(value: unknown, fallback: boolean): boolean {
	return typeof value === 'boolean' ? value : fallback;
}

/** 只接受白名单里的取值，其余一律回落（下拉框用） */
export function coerceChoice<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
	return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** 下拉框存的是数字时用它（控件给回来的一定是字符串） */
export function coerceNumberChoice(value: unknown, allowed: readonly number[], fallback: number): number {
	const parsed = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
	return allowed.includes(parsed) ? parsed : fallback;
}

export function coerceText(value: unknown, fallback = ''): string {
	return typeof value === 'string' ? value : fallback;
}

export function coerceLogLevel(value: unknown): LogLevel {
	return coerceChoice(value, LOG_LEVELS, DEFAULT_SETTINGS.logLevel);
}

/** 方向：只处理那三个值，其余回落默判断（`both`） */
export function coerceDirection(value: unknown): SyncDirection {
	return coerceChoice(value, ['both', 'upload', 'download'] as const, DEFAULT_SETTINGS.syncDirection);
}

export function coerceBundleMode(value: unknown): 'full' | 'changes' {
	return coerceChoice(value, ['full', 'changes'] as const, 'full');
}

/**
 * 「从哪个状态 / 到哪个状态」的取值：留空 ＝ 最新，其余必须是**基准校验值**
 * （16 位十六进制，大小写都收，统一成小写）。
 *
 * 不是版本号的原因：版本号说不出"我们是从哪一份完整备份分出来的"，两边的"第 32 版"可能是两份不同的完整备份
 * （用户实测实际出现过：按代选起点 → 对面报「基准不一致」）。校验值才是"这是哪一份东西"的判据。
 *
 * 这里只做形状检查：万一那一份完整备份已经不在目录里了，导出时会明确报错并列出
 * "现在有哪些状态" —— 不会悄悄换一份。
 */
export function coerceAnchorFingerprint(value: unknown): string {
	const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
	return /^[0-9a-f]{16}$/.test(text) ? text : '';
}

/** 「从 / 到」设置项 → 引擎参数：null ＝ 最新 */
export function anchorFingerprintOf(value: string): string | null {
	const coerced = coerceAnchorFingerprint(value);
	return coerced === '' ? null : coerced;
}

/**
 * 把 `loadData()` 拿到的原始数据收敛成一份完整的设置。
 *
 * 比 `Object.assign({}, DEFAULT_SETTINGS, data)` 稳：那种写法会把脏值原样留下
 * （`logLevel: "xyz"` 就一直躺在 data.json 里），这里每个字段都过一遍收敛规则，
 * 缺字段补默认值、坏字段回用默认值。
 */
export function settingsFrom(data: unknown): PluginSettings {
	const raw = (data ?? {}) as Record<string, unknown>;
	/**
	 * 「保存后同步」的迁移：老 data.json 里是**开关 + 间隔**两项，现在合成一个下拉（0 ＝ 不同步）。
	 * 关着的时候必须取 0 —— 不这样配置的话，用户原本没开自动同步，升级后会因为
	 * 存着的那个 30 秒而突然开始往磁盘写（这类"静悄悄改了行为"是最不能接受的）。
	 */
	const saveDelay = raw.syncAfterSave === false ? 0 : raw.syncAfterSaveDelay;
	/**
	 * 迁移：0.8.0 删除了「同步到本地副本」通道，`targetDir` 与 `syncDirection` 随之消失。
	 *
	 * 老用户的包默认就放在 `<目标文件夹>/.lsave/bundles` —— 把「同步包文件夹」
	 * 迁移成这个路径：包还在原处，用户不必重新找一遍。自己填过包目录的照旧不动。
	 * 两个老字段留在旧 `data.json` 里不读即可（`settingsFrom` 不会把这些字段带进内存）。
	 */
	const legacyTarget = coerceText(raw.targetDir).trim();
	const rawBundleDir = coerceText(raw.bundleDir, DEFAULT_SETTINGS.bundleDir);
	const bundleDir = rawBundleDir.trim() === '' && legacyTarget !== ''
		? toNative(legacyTarget, `${BUNDLE_ROOT_DIR}/${BUNDLE_SUBDIR}`)
		: rawBundleDir;
	/**
	 * 迁移：0.16 起「定时导出」和「git 拉取间隔」合并成 `autoSyncInterval` 一个选项。
	 * 老 `gitPullMinutes` 只在 `autoSyncInterval` 为 0（没设过 / 关着）时保底，
	 * 免得只开过 git 拉取的用户升级后不再自动同步。
	 */
	const legacyPullRaw = (raw as unknown as { gitPullMinutes?: unknown }).gitPullMinutes;
	const legacyPullMinutes = coerceNumberChoice(
		legacyPullRaw,
		Object.keys(GIT_PULL_OPTIONS).map(Number),
		0,
	);
	const configuredInterval = coerceNumberChoice(
		raw.autoSyncInterval,
		Object.keys(SYNC_INTERVAL_OPTIONS).map(Number),
		DEFAULT_SETTINGS.autoSyncInterval,
	);
	const unifiedInterval = configuredInterval > 0 ? configuredInterval : legacyPullMinutes;
	/**
	 * 迁移：0.18.9 起导出与应用合并为同一个同步包窗口，左侧栏两个图标也合成一个。
	 * 老 data.json 里两个开关只要有一个是开的，就保留新图标；都关掉才隐藏。
	 */
	const hasLegacyBundleIcon = typeof raw.ribbonExportIcon === 'boolean' || typeof raw.ribbonApplyIcon === 'boolean';
	const legacyBundleIcon = hasLegacyBundleIcon
		? raw.ribbonExportIcon !== false || raw.ribbonApplyIcon !== false
		: DEFAULT_SETTINGS.ribbonBundleIcon;
	return {
		enabled: coerceBoolean(raw.enabled, DEFAULT_SETTINGS.enabled),
		logLevel: coerceLogLevel(raw.logLevel),
		debugLog: coerceBoolean(raw.debugLog, DEFAULT_SETTINGS.debugLog),

		excludePatterns: coerceText(raw.excludePatterns, DEFAULT_SETTINGS.excludePatterns),

		syncOnStartup: coerceBoolean(raw.syncOnStartup, DEFAULT_SETTINGS.syncOnStartup),
		autoSyncInterval: unifiedInterval,
		syncAfterSaveDelay: coerceNumberChoice(
			saveDelay,
			Object.keys(SAVE_DELAY_OPTIONS).map(Number),
			DEFAULT_SETTINGS.syncAfterSaveDelay,
		),

		bundleDir,
		bundleVerify: coerceBoolean(raw.bundleVerify, DEFAULT_SETTINGS.bundleVerify),
		dropBundleToApply: coerceBoolean(raw.dropBundleToApply, DEFAULT_SETTINGS.dropBundleToApply),
		autoApplyIncoming: coerceBoolean(raw.autoApplyIncoming, DEFAULT_SETTINGS.autoApplyIncoming),
		autoApplyIncomingBoth: coerceBoolean(raw.autoApplyIncomingBoth, DEFAULT_SETTINGS.autoApplyIncomingBoth),
		autoExportChanges: coerceBoolean(raw.autoExportChanges, DEFAULT_SETTINGS.autoExportChanges),
		autoExportFull: coerceBoolean(raw.autoExportFull, DEFAULT_SETTINGS.autoExportFull),
		changesFromState: coerceAnchorFingerprint(raw.changesFromState),
		changesToState: coerceAnchorFingerprint(raw.changesToState),
		bundleSizeWarnLimit: coerceNumberChoice(
			raw.bundleSizeWarnLimit,
			Object.keys(SIZE_WARN_OPTIONS).map(Number),
			DEFAULT_SETTINGS.bundleSizeWarnLimit,
		),

		gitEnabled: coerceBoolean(raw.gitEnabled, DEFAULT_SETTINGS.gitEnabled),
		gitRemote: coerceText(raw.gitRemote, DEFAULT_SETTINGS.gitRemote),
		// 分支名留空没意义：变成 main（真正的合法性检查在引擎里，非法值会明确报错）
		gitBranch: coerceText(raw.gitBranch, DEFAULT_SETTINGS.gitBranch).trim() || DEFAULT_SETTINGS.gitBranch,
		syncDirection: coerceDirection(raw.syncDirection),
		gitPath: coerceText(raw.gitPath, DEFAULT_SETTINGS.gitPath),

		// ribbonIcon 是 0.1.0 里的旧名字（那时只有一个图标）：老 data.json 也支持
		ribbonSyncIcon: coerceBoolean(raw.ribbonSyncIcon ?? raw.ribbonIcon, DEFAULT_SETTINGS.ribbonSyncIcon),
		ribbonBundleIcon: coerceBoolean(raw.ribbonBundleIcon, legacyBundleIcon),
		showStatusBar: coerceBoolean(raw.showStatusBar, DEFAULT_SETTINGS.showStatusBar),
	};
}
